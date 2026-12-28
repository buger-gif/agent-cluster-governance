/**
 * 0041 task-entry: small pure projection/validation module for cluster_task.
 *
 * Wired: single + native batch queue + host-periodic watch + real-human gates
 * (high_risk / project_final). Reuses the existing campaign carrier (no second store).
 */
import { normalizeWorkBoundary, boundaryLimits, summarizeWorkQueue, effectiveWorkerSlots, WORK_QUEUE_MAX_ITEMS, WORK_QUEUE_MAX_WORKER_LIMIT } from "./work-queue.js";

export const TASK_ACTIONS = Object.freeze(["plan", "start", "list", "view", "next", "complete", "report", "stop", "resume"]);
export const TEAM_ACTIONS = Object.freeze(["hire", "list", "resize", "fire"]);
export const TASK_CONFIGS = Object.freeze(["single", "batch", "watch"]);
export const TASK_WIRED_CONFIGS = Object.freeze(["single", "batch", "watch"]);
export const TASK_MODES = Object.freeze(["auto", "gated"]);
export const TASK_GATES = Object.freeze(["high_risk", "project_final"]);
export const TASK_SCHEDULE_KINDS = Object.freeze(["after", "every", "at", "daily", "weekly", "cron", "rrule"]);
export const TASK_TERMINAL_STATUSES = Object.freeze(["completed", "cancelled"]);

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function fail(code, status, error, field, nextAction) {
  return { ok: false, code, status, error, ...(field ? { field } : {}), nextAction };
}

function fixNextAction(text) {
  return {
    owner: "agent",
    verb: "fix_fields",
    text,
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function exactKeys(value, allowed) {
  const keys = Object.keys(value);
  return keys.every((key) => allowed.includes(key));
}

function nonEmptyText(value) {
  return typeof value === "string" && Boolean(value.trim());
}

function positiveSeconds(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function invalidTiming(error) {
  return { ok: false, error };
}

/**
 * 归一显式模型选择（provider/model 字符串或 {provider, model} 对象）。
 * 不查模型目录：目录可用性由 engine/planner 的 selectModel 层检查。
 * 成功返回 { ok: true, value: { provider, model, text } }；失败返回
 * { ok: false, error: "<中文原因>", field: "model" }。
 */
export function normalizeExplicitModel(raw) {
  const fail = (error) => ({ ok: false, error, field: "model" });
  const validPart = (value) => typeof value === "string" && value.length > 0 && !/\s/.test(value);
  if (typeof raw === "string") {
    if (!raw || /\s/.test(raw)) return fail("model 必须是 \"provider/model\" 字符串（含且仅含一个 /，无空白字符）。");
    const parts = raw.split("/");
    if (parts.length !== 2 || !validPart(parts[0]) || !validPart(parts[1])) {
      return fail("model 必须是 \"provider/model\" 字符串（含且仅含一个 /，provider 与 model 均非空且无空白字符）。");
    }
    return { ok: true, value: { provider: parts[0], model: parts[1], text: `${parts[0]}/${parts[1]}` } };
  }
  if (isPlainObject(raw)) {
    const keys = Object.keys(raw).filter((key) => raw[key] !== undefined);
    if (!keys.every((key) => key === "provider" || key === "model")) {
      return fail("model 对象只接受 provider 与 model 两个非空字符串字段。");
    }
    if (!validPart(raw.provider) || !validPart(raw.model)) {
      return fail("model 对象的 provider 与 model 必须为非空且不含空白字符的字符串。");
    }
    return { ok: true, value: { provider: raw.provider, model: raw.model, text: `${raw.provider}/${raw.model}` } };
  }
  return fail("model 必须是 \"provider/model\" 字符串或 {provider, model} 对象。");
}

/**
 * Validate only the stable outer ScheduleTiming shape; host owns date/rrule syntax
 * and timezone validation. The start payload is strictly `{timing}` (no extra fields).
 */
export function normalizeTaskSchedule(raw) {
  if (!isPlainObject(raw) || !exactKeys(raw, ["timing"]) || !isPlainObject(raw.timing)) {
    return invalidTiming("schedule 只接受对象 {timing:{...}}（精确字段 timing；不接受字符串、旧 rrule 简写或额外字段）。");
  }
  const timing = raw.timing;
  const kind = timing.kind;
  if (!TASK_SCHEDULE_KINDS.includes(kind)) {
    return invalidTiming(`schedule.timing.kind 只接受 ${TASK_SCHEDULE_KINDS.join("/")}。`);
  }
  if (kind === "after" || kind === "every") {
    const field = kind === "after" ? "after_seconds" : "every_seconds";
    if (!exactKeys(timing, ["kind", field]) || !positiveSeconds(timing[field])) {
      return invalidTiming(`schedule.timing（${kind}）只接受 kind 与正数 ${field}（秒）。`);
    }
    return { ok: true, value: { timing: { kind, [field]: timing[field] } } };
  }
  if (kind === "at") {
    const at = timing.at;
    const atObject = isPlainObject(at) && exactKeys(at, ["date", "time", "time_zone"])
      && nonEmptyText(at.date) && nonEmptyText(at.time) && nonEmptyText(at.time_zone);
    if (!exactKeys(timing, ["kind", "at"]) || !(nonEmptyText(at) || atObject)) {
      return invalidTiming("schedule.timing（at）只接受 kind 与 at（非空时间字符串，或 {date,time,time_zone} 非空字符串）。");
    }
    return { ok: true, value: { timing: { kind, at: atObject ? { date: at.date, time: at.time, time_zone: at.time_zone } : at } } };
  }
  if (kind === "daily") {
    const daily = timing.daily;
    if (!exactKeys(timing, ["kind", "daily"]) || !isPlainObject(daily)
      || !exactKeys(daily, ["time", "time_zone"]) || !nonEmptyText(daily.time) || !nonEmptyText(daily.time_zone)) {
      return invalidTiming("schedule.timing（daily）只接受 daily:{time,time_zone}（均非空字符串）。");
    }
    return { ok: true, value: { timing: { kind, daily: { time: daily.time, time_zone: daily.time_zone } } } };
  }
  if (kind === "weekly") {
    const weekly = timing.weekly;
    const weekdays = weekly?.weekdays;
    const weekdaysOk = Array.isArray(weekdays) && weekdays.length > 0
      && weekdays.every((day) => Number.isInteger(day) && day >= 1 && day <= 7)
      && new Set(weekdays).size === weekdays.length;
    if (!exactKeys(timing, ["kind", "weekly"]) || !isPlainObject(weekly)
      || !exactKeys(weekly, ["time", "time_zone", "weekdays"])
      || !nonEmptyText(weekly.time) || !nonEmptyText(weekly.time_zone) || !weekdaysOk) {
      return invalidTiming("schedule.timing（weekly）只接受 weekly:{time,time_zone,weekdays}，weekdays 为不重复的 1..7 整数非空数组。");
    }
    return { ok: true, value: { timing: { kind, weekly: { time: weekly.time, time_zone: weekly.time_zone, weekdays: [...weekdays] } } } };
  }
  if (kind === "cron") {
    const cron = timing.cron;
    if (!exactKeys(timing, ["kind", "cron"]) || !isPlainObject(cron)
      || !exactKeys(cron, ["expression", "time_zone"]) || !nonEmptyText(cron.expression) || !nonEmptyText(cron.time_zone)) {
      return invalidTiming("schedule.timing（cron）只接受 cron:{expression,time_zone}（均非空字符串）。");
    }
    return { ok: true, value: { timing: { kind, cron: { expression: cron.expression, time_zone: cron.time_zone } } } };
  }
  if (!exactKeys(timing, ["kind", "rrule"]) || !nonEmptyText(timing.rrule)) {
    return invalidTiming("schedule.timing（rrule）只接受 kind 与非空 rrule 字符串。");
  }
  return { ok: true, value: { timing: { kind, rrule: timing.rrule } } };
}

/**
 * Validate and normalize the start payload (0044 §5.3).
 * The caller never selects a topology/config/mode: the presence of items/schedule/gates
 * derives the shape. Unwired shapes fail closed before any task is created.
 * Returns {ok:true, value} or a structured failure with a safe in-place next action.
 */
export function normalizeTaskStart(rawArgs = {}) {
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
  const allowed = new Set(["action", "goal", "doneWhen", "model", "boundary", "teamId", "planId", "items", "schedule", "gates"]);
  const unknown = Object.keys(args).filter((key) => !allowed.has(key) && args[key] !== undefined);
  if (unknown.length) {
    const legacy = unknown.includes("config") || unknown.includes("mode") || unknown.includes("topology") || unknown.includes("preset") || unknown.includes("teamSize");
    return fail("TASK_INVALID_ARGUMENT", 422,
      legacy
        ? `start 不再接受选择字段：${unknown.join("、")}。构型由字段推导：无 items/schedule 是 single，有 items 是 batch，有 schedule 是 watch，有 gates 是 gated；本次未创建任务。`
        : `不支持的参数：${unknown.join("、")}；start 只接受 goal/doneWhen/boundary 或 planId，以及可选的 teamId/items/schedule/gates。`,
      unknown[0],
      fixNextAction(legacy
        ? "删掉 config/mode/topology/preset/teamSize；单件只留 goal/doneWhen/boundary，批量再传 items，向现有团队交办再传 teamId。"
        : "删掉不支持的字段，只留 goal/doneWhen/boundary（可选 teamId/items/schedule/gates）或已复核 planId。"));
  }
  let planId = null;
  if (args.planId !== undefined && args.planId !== null) {
    if (typeof args.planId !== "string" || !args.planId.trim() || args.planId.trim().length > 160) {
      return fail("TASK_PLAN_INVALID", 422, "planId 必须是非空字符串（≤160 字），来自规划团队交付的已复核 WorkPlan。", "planId",
        fixNextAction("传规划团队回执里的 planId；不要自造 planId。"));
    }
    planId = args.planId.trim();
    const conflicts = ["goal", "doneWhen", "model", "boundary", "teamId", "items", "schedule", "gates"]
      .filter((key) => args[key] !== undefined && args[key] !== null);
    if (conflicts.length) {
      return fail("TASK_PLAN_CONFLICT", 422, `planId 已带规划的工作项/边界/团队资格，不能同时传 ${conflicts.join("、")}；本次未创建任务。`, "planId",
        fixNextAction("start 只传 planId 启用已复核规划；要改目标请让规划团队出新 revision，不要逐项手改。"));
    }
    return { ok: true, value: { config: "plan", mode: "auto", planId } };
  }
  let model = null;
  if (args.model !== undefined && args.model !== null) {
    const checkedModel = normalizeExplicitModel(args.model);
    if (!checkedModel.ok) {
      return fail("TASK_MODEL_INVALID", 422, checkedModel.error, "model",
        fixNextAction("传 model=\"provider/model\"（或 {provider, model}）；不需要显式模型时省略该字段。"));
    }
    if (args.schedule !== undefined && args.schedule !== null) {
      return fail("TASK_MODEL_CONFLICT", 422,
        "model 不能与 schedule（watch 值守）同用：值守按宿主周期唤醒，不支持逐次指定模型。", "model",
        fixNextAction("去掉 model，用默认模型继续值守；或去掉 schedule 改用 single/batch 指定 model。"));
    }
    model = checkedModel.value.text;
  }
  const goal = nonEmptyString(args.goal);
  if (!goal) {
    return fail("TASK_GOAL_REQUIRED", 422, "goal 必填：写清要什么结果。", "goal",
      fixNextAction("在 goal 里写清要什么结果，再调用一次 action=start；不要先建空任务。"));
  }
  const doneWhen = nonEmptyString(args.doneWhen);
  if (!doneWhen) {
    return fail("TASK_DONEWHEN_REQUIRED", 422, "doneWhen 必填：写清怎么算完成、如何核对。", "doneWhen",
      fixNextAction("在 doneWhen 里写清可核对的完成标准和证据，再调用一次 action=start；不要先建空任务。"));
  }

  let items = null;
  if (args.items !== undefined && args.items !== null) {
    if (!Array.isArray(args.items)) {
      return fail("TASK_INVALID_ARGUMENT", 422, "items 必须是字符串数组（有 items 即推导为 batch）。", "items",
        fixNextAction("items 每项是一个可独立领取的非空字符串。"));
    }
    if (args.items.length === 0) {
      return fail("TASK_ITEMS_REQUIRED", 422, "items 为空：不能启动空 batch 工作池。", "items",
        { owner: "agent", verb: "fix_fields", text: "在 items 里列出可分别领取的工作项；单件任务不要传 items。" });
    }
    if (args.items.length > WORK_QUEUE_MAX_ITEMS) {
      return fail("TASK_ITEMS_TOO_MANY", 422, `batch 最多 ${WORK_QUEUE_MAX_ITEMS} 个 item。`, "items",
        { owner: "agent", verb: "fix_fields", text: "拆成多批，或把同质项收敛到上限内。" });
    }
    items = [];
    for (let i = 0; i < args.items.length; i += 1) {
      const item = args.items[i];
      if (typeof item !== "string" || !item.trim() || item.trim().length > 8000) {
        return fail("TASK_ITEM_INVALID", 422, `items[${i}] 必须是非空字符串（≤8000 字）。`, `items[${i}]`,
          fixNextAction("每一项写清独立目标和可交接范围；删掉空项或非字符串项。"));
      }
      items.push(item.trim());
    }
  }

  let schedule = null;
  if (args.schedule !== undefined && args.schedule !== null) {
    const checkedSchedule = normalizeTaskSchedule(args.schedule);
    if (!checkedSchedule.ok) {
      return fail("TASK_SCHEDULE_INVALID", 422, checkedSchedule.error, "schedule",
        fixNextAction("schedule 只传 {timing:{kind:after|every|at|daily|weekly|cron|rrule,...}}；时间语法与 IANA 时区由宿主校验。"));
    }
    schedule = checkedSchedule.value;
  }

  let gates = null;
  if (args.gates !== undefined && args.gates !== null) {
    if (!Array.isArray(args.gates) || args.gates.length === 0) {
      return fail("TASK_GATES_INVALID", 422, "gates 必须是非空数组（有 gates 即推导为 gated，每个元素是一个真人关口）。", "gates",
        fixNextAction("gates 只从 high_risk、project_final 选择；不是真人关口请删掉。"));
    }
    const normalizedGates = [];
    for (let i = 0; i < args.gates.length; i += 1) {
      const gate = args.gates[i];
      if (typeof gate !== "string" || !gate.trim()) {
        return fail("TASK_GATES_INVALID", 422, `gates[${i}] 必须是非空字符串。`, `gates[${i}]`,
          fixNextAction("gates 只从 high_risk、project_final 选择。"));
      }
      const name = gate.trim();
      if (name === "stage_final") {
        return fail("TASK_GATES_UNSUPPORTED", 422,
          "stage_final 不支持：当前 single/batch 没有独立 stage 边界；gate 只支持 high_risk（开工前）与 project_final（最终收口前）。", "gates",
          fixNextAction("删掉 stage_final；确需阶段分界请拆成独立有界任务，最终收口用 project_final。"));
      }
      if (!TASK_GATES.includes(name)) {
        return fail("TASK_GATES_INVALID", 422, `未知 gate ${JSON.stringify(name)}；只支持 high_risk、project_final。`, "gates",
          fixNextAction("gates 只从 high_risk、project_final 选择。"));
      }
      if (!normalizedGates.includes(name)) normalizedGates.push(name);
    }
    gates = normalizedGates;
  }

  let teamId = null;
  if (args.teamId !== undefined && args.teamId !== null) {
    if (typeof args.teamId !== "string" || !args.teamId.trim()) {
      return fail("TASK_INVALID_ARGUMENT", 422, "teamId 必须是非空字符串（传 teamId 即向该现有团队交办）。", "teamId",
        fixNextAction("用 cluster_team action=list 查看本工作区团队 id，再传 teamId；本次未创建任务。"));
    }
    teamId = args.teamId.trim();
  }

  if (items && schedule) {
    return fail("TASK_CONFIG_CONFLICT", 422, "不能同时给 items 与 schedule：一个任务只能有一种构型。", "schedule",
      fixNextAction("二选一：批量工作池只给 items；持续值守只给 schedule。"));
  }
  if (schedule && gates) {
    return fail("TASK_GATES_CONFIG_CONFLICT", 422, "schedule 不能与 gates 同用：watch 是宿主周期唤醒，不承载单次/批次真人关口。", "gates",
      fixNextAction("值守只传 schedule；要 high_risk/project_final 真人关口请改交办 single 或 batch（items+gates）。"));
  }
  if (teamId && gates) {
    return fail("TASK_GATES_CONFIG_CONFLICT", 422, "teamId 不能与 gates 同用：团队交办路径尚未承载真人关口。", "gates",
      fixNextAction("删掉 gates 走普通团队交办；或去掉 teamId 在本项目负责人任务上交办 gated single/batch。"));
  }
  const config = items ? "batch" : schedule ? "watch" : "single";
  const mode = gates ? "gated" : "auto";
  if (teamId && config !== "single") {
    return fail("TASK_TEAM_CONFIG_UNWIRED", 422, `当前组合不受支持：向现有团队交办只接受单件任务，不能同时传 teamId 与 ${config}${gates ? "/gates" : ""}；本次未创建任务。`, "teamId",
      fixNextAction("要交给指定团队：去掉 items 用单件交办（goal/doneWhen/teamId）；要用 items 原生工作池：去掉 teamId，池由本工作区常驻团队 Leader 用 next 领取（需工作区已有 active 常驻团队）。"));
  }
  // 普通任务、batch 与 teamId 交办共用同一 boundary 口径；workerLimit 只在 batch/team 语义下接通。
  const boundaryChecked = normalizeWorkBoundary(args.boundary, { allowWorkerLimit: config === "batch" || Boolean(teamId), maxWorkerLimit: WORK_QUEUE_MAX_WORKER_LIMIT });
  if (!boundaryChecked.ok) {
    const rawField = String(boundaryChecked.field || "boundary");
    const isMaxWallMs = rawField.includes("maxWallMs") || (args.boundary && typeof args.boundary === "object" && args.boundary.maxWallMs !== undefined && !boundaryChecked.value);
    if (isMaxWallMs || rawField.includes("maxWallMs")) {
      return fail("TASK_BOUNDARY_INVALID", 422, boundaryChecked.error || "boundary 不支持 maxWallMs。", rawField.startsWith("boundary.") ? rawField : `boundary.${rawField}`,
        fixNextAction("boundary 不支持 maxWallMs；请删除该字段，需要限时改传 boundary.deadlineAt（ISO 时间字符串）。"));
    }
    const fieldOut = rawField === "boundary" || rawField.startsWith("boundary.") ? rawField : `boundary.${rawField}`;
    return fail("TASK_BOUNDARY_INVALID", 422, boundaryChecked.error, fieldOut,
      fixNextAction("boundary 只含 writeScope、permission、maxTokens、deadlineAt；batch 或 teamId 交办还可给 workerLimit。"));
  }
  const boundaryValue = boundaryChecked.value;
  const explicitPermission = typeof boundaryValue.permission === "string" ? boundaryValue.permission : null;
  if (explicitPermission && (config !== "single" || teamId)) {
    return fail("TASK_BOUNDARY_INVALID", 422,
      "boundary.permission 只对不带 teamId 的普通单件 start 生效；batch、teamId 交办与 watch 不假接沙箱档位。",
      "boundary.permission",
      fixNextAction("去掉 teamId/items/schedule 用普通单件 start，或删掉 boundary.permission 按默认档位执行。"));
  }
  if (teamId) {
    const unenforceable = ["writeScope", "maxTokens", "deadlineAt", "permission"]
      .filter((key) => boundaryValue[key] !== undefined);
    if (unenforceable.length > 0) {
      return fail("TEAM_BOUNDARY_UNENFORCEABLE", 422,
        `向现有常驻团队交办只真实执行 workerLimit；boundary.${unenforceable[0]} 不能由团队交办强制执行，不能假装接受。`,
        `boundary.${unenforceable[0]}`,
        fixNextAction("teamId 交办只保留 workerLimit（整数 0..64，0 表示仅 Leader 本人执行）；需要 writeScope/permission/maxTokens/deadlineAt 请去掉 teamId 改用普通任务。"));
    }
  }
  const writeScope = Array.isArray(boundaryValue.writeScope) ? boundaryValue.writeScope : null;
  const budget = boundaryLimits(boundaryValue);
  const writes = Array.isArray(writeScope) && writeScope.length > 0;
  if (explicitPermission === "readonly" && writes) {
    return fail("TASK_BOUNDARY_INVALID", 422, "boundary.permission=readonly 与 boundary.writeScope 同时给出冲突：只读档不接受写域。", "boundary.permission",
      fixNextAction("二选一：只读核查删掉 writeScope，或写任务改 permission:workspace / full。"));
  }
  const value = {
    goal, doneWhen, boundary: boundaryValue, config, mode, writes, writeScope, budget: Object.keys(budget).length ? budget : null,
  };
  if (explicitPermission) value.permission = explicitPermission;
  if (model) value.model = model;
  if (config === "batch") {
    value.items = items;
    value.workerLimit = boundaryValue.workerLimit;
  }
  if (schedule) value.schedule = schedule;
  if (gates) value.gates = [...gates];
  if (teamId) value.teamId = teamId;
  return { ok: true, value };
}
function shortTitle(text) {
  const line = String(text || "").split(/\r?\n/).map((item) => item.trim()).find(Boolean) || "任务";
  return line.length > 80 ? `${line.slice(0, 77)}…` : line;
}

/**
 * Translate normalized single task input into the existing cluster_run.execute shape.
 * The old public tool schema is never exposed; only internal wiring uses these carriers.
 */
export function translateTaskStart(value) {
  const goal = value.goal;
  const doneWhen = value.doneWhen;
  const writes = value.writes === true;
  const explicitPermission = typeof value.permission === "string" ? value.permission : null;
  const effectivePermission = explicitPermission || (writes ? "workspace" : "readonly");
  const verifyPrompt = `验收标准（doneWhen）：\n${doneWhen}\n\n逐条核对上述标准是否有可回读证据并满足；任一未满足即不通过。`;
  const prompt = `${goal}\n\n验收标准（doneWhen）：\n${doneWhen}`;
  const singleUnit = { title: shortTitle(goal), prompt };
  if (writes) singleUnit.writeScope = [...value.writeScope];
  if (explicitPermission) singleUnit.permission = explicitPermission;
  const batch = value.config === "batch" && Array.isArray(value.items);
  const units = batch
    ? value.items.map((item) => {
        const unit = { title: shortTitle(item), prompt: `${item}\n\n验收标准（doneWhen）：\n${doneWhen}` };
        if (writes) unit.writeScope = [...value.writeScope];
        if (explicitPermission) unit.permission = explicitPermission;
        return unit;
      })
    : [singleUnit];
  const request = {
    objective: goal,
    stage: effectivePermission === "full" ? "S3" : (effectivePermission === "workspace" ? "S2" : "S1"),
    permission: effectivePermission,
    writeMode: effectivePermission === "readonly" ? "readOnly" : (writes ? "partitioned" : "shared"),
    risk: "r1",
    taskSpec: { coupling: "independent" },
    units,
    verify: true,
    maxFixRounds: batch ? 0 : 1,
    verifyPrompt,
    topology: batch ? "mapReduce" : "single",
  };
  if (value.budget) request.budget = { ...value.budget };
  if (value.model) request.model = value.model;
  if (batch) {
    // 只把已经归一化过的结构化队列意图交给 run.execute；engine 在 planner 建好单位后据此落 workQueue。
    request.taskEntry = {
      config: "batch", mode: value.mode === "gated" ? "gated" : "auto", queue: true, items: [...value.items], doneWhen,
      boundary: { ...value.boundary },
      ...(value.mode === "gated" ? { gates: [...value.gates] } : {}),
    };
  } else if (value.mode === "gated") {
    request.taskEntry = {
      config: "single", mode: "gated", gates: [...value.gates], doneWhen,
      boundary: { ...value.boundary },
    };
  } else if (value.config === "watch") {
    request.taskEntry = {
      config: "watch", mode: "auto", schedule: { timing: JSON.parse(JSON.stringify(value.schedule.timing)) }, doneWhen,
      boundary: { ...value.boundary },
    };
  }
  return request;
}

/** Best-effort (never authoritative) config projection for both new and legacy carriers. */
export function deriveTaskConfig(carrier, summary = null) {
  const c = carrier || {};
  const s = summary || {};
  const explicit = c.taskEntry?.config || c.taskConfig || c.management?.config;
  if (TASK_CONFIGS.includes(explicit)) return explicit;
  const topology = String(c.topology || s.topology || "").trim();
  if (topology === "eventDriven") return "watch";
  if (["mapReduce", "dynamicDAG", "deterministic", "serialWorkflow", "smallCell"].includes(topology)) return "batch";
  if (topology === "single") return "single";
  if (c.taskSpec?.duration === "continuous") return "watch";
  const total = Array.isArray(c.units) ? c.units.length : Number(s.totalUnits);
  if (Number.isFinite(total) && total > 1) return "batch";
  return "single";
}

/** Best-effort management-mode projection; old carriers default to auto. */
export function deriveTaskMode(carrier, summary = null) {
  const c = carrier || {};
  const s = summary || {};
  const explicit = c.taskEntry?.mode || c.taskMode || c.management?.mode || s.taskMode;
  return TASK_MODES.includes(explicit) ? explicit : "auto";
}

function pushUnique(list, value) {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (trimmed && !list.includes(trimmed)) list.push(trimmed);
}

function ownerFrom(carrier, summary, projectOwner) {
  const c = carrier || {};
  const s = summary || {};
  const live = projectOwner && typeof projectOwner === "object" ? projectOwner : (c.projectOwner && typeof c.projectOwner === "object" ? c.projectOwner : (s.projectOwner && typeof s.projectOwner === "object" ? s.projectOwner : null));
  if (live) {
    const role = live.role || "primary";
    return {
      role,
      sessionId: live.sessionId || null,
      name: live.name || live.agentName || live.agent || null,
      state: live.state || "unknown",
      source: live.source || null,
    };
  }
  const sup = c.supervisor && typeof c.supervisor === "object" ? c.supervisor : (s.supervisor && typeof s.supervisor === "object" ? s.supervisor : null);
  if (sup) {
    return {
      role: c.projectOwnerRole || s.projectOwnerRole || "primary",
      sessionId: sup.sessionId || null,
      name: sup.name || sup.agent || null,
      state: c.projectOwnerState || s.projectOwnerState || "unknown",
      source: "campaign.supervisor",
    };
  }
  if (c.owner && typeof c.owner === "object" && (c.owner.sessionId || c.owner.name || c.owner.agentName)) {
    return { role: "primary", sessionId: c.owner.sessionId || null, name: c.owner.name || c.owner.agentName || null, state: c.projectOwnerState || "unknown", source: "campaign.owner" };
  }
  if (s.projectOwnerRole) return { role: s.projectOwnerRole, sessionId: null, name: s.projectOwnerName || null, state: s.projectOwnerState || "unknown", source: "summary" };
  return null;
}

function evidencePointers(carrier) {
  const c = carrier || {};
  const out = [];
  const delivery = c.delivery && typeof c.delivery === "object" ? c.delivery : null;
  if (delivery?.evidenceHash) pushUnique(out, `delivery.evidenceHash=${String(delivery.evidenceHash).slice(0, 160)}`);
  for (const node of Array.isArray(c.nodes) ? c.nodes : []) {
    if (!node || typeof node !== "object") continue;
    if (node.verification && typeof node.verification === "object") {
      const accepted = Array.isArray(node.verification.acceptedUnitIds) ? node.verification.acceptedUnitIds.length : "-";
      const ok = node.verification.checksOk;
      out.push(`node:${node.id || node.nodeId || "?"}.verification（accepted=${accepted}，checksOk=${ok === undefined ? "-" : String(ok)}）`);
    }
    for (const refSource of [node.evidence, node.result?.evidence]) {
      for (const item of Array.isArray(refSource) ? refSource : []) {
        if (typeof item === "string" && item.trim()) {
          out.push(`node:${node.id || node.nodeId || "?"}.evidence=${item.trim().slice(0, 160)}`);
        } else if (item && typeof item === "object") {
          const ref = item.ref || item.path || item.url || item.file || item.hash || item.title;
          if (ref) out.push(`node:${node.id || node.nodeId || "?"}.evidence:${item.type || "ref"}=${String(ref).slice(0, 160)}`);
        }
      }
    }
  }
  const queue = summarizeWorkQueue(c);
  if (queue) {
    for (const item of queue.items) {
      if (item.evidence.length) {
        const first = item.evidence[0];
        const ref = typeof first === "string" ? first : first?.ref;
        if (ref) out.push(`queue:${item.itemId}.evidence=${String(ref).slice(0, 160)}`);
      }
    }
  }
  return out.slice(0, 8);
}

function humanDecisions(carrier, status, view) {
  const c = carrier || {};
  const items = [];
  if (status === "delivered") items.push({ kind: "delivery_decision", id: null, text: "等待真人在面板验收或拒收；未回应不算同意" });
  for (const approval of Array.isArray(c.approvals) ? c.approvals : []) {
    if (!approval || approval.state !== "pending") continue;
    const scope = typeof approval.scope === "string" ? `：${approval.scope.slice(0, 100)}` : "";
    const gate = typeof approval.gate === "string" && approval.gate ? approval.gate : null;
    const gateText = gate === "high_risk" ? "（高风险开工：批准前不执行任何工作）"
      : gate === "project_final" ? "（项目最终收口：全部工作已 verified，批准前不收口）"
        : "";
    items.push({
      kind: "approval", id: approval.requestId || approval.id || null,
      ...(gate ? { gate } : {}),
      text: `${gate ? `待真人批准${gateText}` : `待真人批准${scope}`}；未回应不算同意`,
    });
  }
  for (const question of Array.isArray(c.questions) ? c.questions : []) {
    if (!question || question.state !== "open") continue;
    items.push({ kind: "question", id: question.id || null, text: `待真人回答：${String(question.text || "未说明").slice(0, 140)}` });
  }
  if (!items.length && (status === "awaiting-human" || view?.category === "awaiting_human")) {
    const reason = c.awaitingReason || c.blocked?.reason || c.blockedReason || "等待人工决定";
    items.push({ kind: "human_decision", id: null, text: `待真人决定：${String(reason).slice(0, 160)}` });
  }
  return items.length ? items.slice(0, 6) : null;
}

function gapsFor(carrier, view, owner, evidence, config, mode, humanDecision) {
  const c = carrier || {};
  const status = String(c.status || view?.status || "unknown");
  const gaps = [];
  const acceptance = view?.acceptance || null;
  if (status === "completed") {
    if (acceptance?.verdict !== "passed") gaps.push("执行已结束但未通过独立验收；completed 不等于验收通过");
  }
  if (status === "delivered" && acceptance?.verdict !== "passed") gaps.push("已交付待验收，但尚未取得独立验收通过");
  if (acceptance && acceptance.verdict === "passed" && acceptance.independent === false) gaps.push("只有自验（非独立），不得称已验收");
  if (acceptance?.verificationMode === "legacy") gaps.push("旧载体没有独立验收声明，不能按已通过看待");
  if (acceptance?.verificationMode === "lead-self") gaps.push("未独立验收（lead-self）");
  if (status === "blocked") gaps.push(`受阻：${String(c.blocked?.reason || c.blockedReason || view?.blockedReason || "原因见详情").slice(0, 160)}`);
  if (status === "awaiting-human") gaps.push(`待人工：${String(c.awaitingReason || c.blocked?.reason || "等待决定").slice(0, 160)}`);
  if (status === "paused") gaps.push("已暂停：保留断点，先核对停手原因");
  if (!owner) gaps.push("owner 未知：没有可确认的负责人");
  else if (owner.state && !["active", "unknown"].includes(owner.state)) gaps.push(`owner ${owner.state}：当前无在岗负责人，需同一 task 换绑或停止`);
  if (!evidence.length) gaps.push("尚无验收/交付证据指针");
  if (status === "delivered" && !(c.delivery && c.delivery.evidenceHash)) gaps.push("交付未附证据 hash");
  if (config === "watch") {
    const watch = c.taskEntry?.watch && typeof c.taskEntry.watch === "object" ? c.taskEntry.watch : null;
    if (!watch?.hostScheduleId) gaps.push("值守尚未绑定宿主定时任务：本次未接管持续唤醒");
    else if (watch.status === "removed") gaps.push("宿主定时任务已删除：值守不再周期唤醒");
  }
  const queue = summarizeWorkQueue(c);
  if (queue) {
    if (queue.counts.delivered > 0) gaps.push(`工作池有 ${queue.counts.delivered} 项 delivered 待不同执行实体独立复核（verified 即收口；不等待真人 accepted）`);
    if (queue.counts.blocked > 0) gaps.push(`工作池有 ${queue.counts.blocked} 项 blocked，需 owner 查看原因与证据`);
    if (queue.counts.open === 0 && queue.counts.running === 0 && queue.counts.delivered === 0 && queue.counts.blocked > 0) gaps.push("工作池无待领项，只剩 blocked");
    if (queue.activeClaimCount > 0) gaps.push(`工作池有 ${queue.activeClaimCount} 个活动 claim（租约到期后自动回收为可领）`);
  }
  if (humanDecision?.length && !gaps.length) gaps.push("有待真人决定");
  return gaps.slice(0, 8);
}

function nextActionFor(carrier, view, owner, status, taskId, humanDecision) {
  const entry = taskId ? { tool: "cluster_task", args: { action: "view", taskId } } : null;
  const withEntry = (value) => ({ ...value, ...(entry ? { entry } : {}) });
  if (status === "cancelled") return { owner: "none", verb: "none", text: "已取消：不再派发，也不自动续跑。" };
  if (status === "delivered") return withEntry({ owner: "human", verb: "decide", text: "等待真人在面板验收或拒收；agent 不得代签，未回应不算同意。" });
  if (status === "awaiting-human" || (status === "blocked" && view?.category === "awaiting_human")) {
    return withEntry({ owner: "human", verb: "decide", text: "有真人决定待处理；先看 humanDecision，未回应不算同意。" });
  }
  if (status === "completed") {
    if (view?.acceptance?.verdict === "passed") return withEntry({ owner: "human", verb: "decide", text: "独立验收已通过；仍需按现有交付/验收门禁由真人签收。" });
    return withEntry({ owner: "agent", verb: "inspect_gaps", text: "执行已结束但未取得独立验收通过；先看 gaps 与证据，不得称完成。" });
  }
  if (status === "blocked") return withEntry({ owner: "agent", verb: "inspect", text: "先看阻断原因与 gaps；按现有控制语义修复或停手，不要重复创建。" });
  if (status === "paused") return withEntry({ owner: "agent", verb: "resume_or_stop", text: "保留断点；核对停手原因后按现有控制语义恢复或停止，不要重复创建。" });
  if (!owner || (owner.state && !["active", "unknown"].includes(owner.state))) {
    return withEntry({ owner: "human", verb: "reassign_or_stop", text: "原 owner 不在岗或未知；由有权限入口把同一 task id 换绑给新 session，或停止；不要另建任务。" });
  }
  if (["planned", "planning", "deferred"].includes(status)) {
    return withEntry({ owner: "agent", verb: "monitor", text: "已受理，等待调度；无需重复创建，用 view 回读进度。" });
  }
  if (humanDecision?.length) return withEntry({ owner: "human", verb: "decide", text: "先处理待真人决定；未回应不算同意。" });
  return withEntry({ owner: "agent", verb: "monitor", text: "由 owner 按 goal、doneWhen、boundary 推进；无需重复创建，用 view 回读进度与缺口。" });
}

/**
 * Compact, read-only task card. All inputs are carriers from the existing campaign store.
 * `view` is the optional state-view projection; callers pass it so this module stays pure.
 */
export function projectTaskCard(carrier, { summary = null, view = null, projectOwner = null } = {}) {
  const c = carrier || {};
  const status = String(c.status || summary?.status || "unknown");
  const taskId = String(c.id || summary?.id || "");
  const config = deriveTaskConfig(c, summary);
  const mode = deriveTaskMode(c, summary);
  const owner = ownerFrom(c, summary, projectOwner);
  const evidence = evidencePointers(c);
  const humanDecision = humanDecisions(c, status, view);
  const gaps = gapsFor(c, view, owner, evidence, config, mode, humanDecision);
  let nextAction = nextActionFor(c, view, owner, status, taskId, humanDecision);
  const rawWatch = config === "watch" && c.taskEntry?.watch && typeof c.taskEntry.watch === "object" ? c.taskEntry.watch : null;
  const watch = rawWatch ? {
    scheduleId: typeof rawWatch.hostScheduleId === "string" && rawWatch.hostScheduleId ? rawWatch.hostScheduleId : null,
    status: typeof rawWatch.status === "string" && rawWatch.status ? rawWatch.status : (rawWatch.removedAt ? "removed" : "unknown"),
    timing: rawWatch.timing || c.taskEntry?.schedule?.timing || null,
    scheduledAt: rawWatch.scheduledAt || null,
    removedAt: rawWatch.removedAt || null,
  } : null;
  if (watch?.scheduleId && watch.status !== "removed" && status === "completed") {
    nextAction = {
      owner: "agent", verb: "monitor",
      text: `宿主定时任务 ${watch.scheduleId} 仍为 ${watch.status}：到点会周期唤醒 owner 检查新事件（会跑模型）；本次工作已结束不代表值守继续有新工作，用 stop 删除宿主值守。`,
      entry: { tool: "cluster_task", args: { action: "view", taskId } },
    };
  }
  const queueFull = summarizeWorkQueue(c);
  const queue = queueFull ? {
    state: queueFull.state, counts: queueFull.counts, activeClaimCount: queueFull.activeClaimCount,
    oldestLeaseUntil: queueFull.oldestLeaseUntil, deliveredIsAccepted: false,
  } : null;
  if (queueFull && !["cancelled", "blocked", "paused", "delivered", "completed"].includes(status)) {
    if (queueFull.counts.open > 0) {
      nextAction = {
        owner: "agent", verb: "next",
        text: `工作池尚有 ${queueFull.counts.open} 项可领取：在岗 Leader 用 cluster_task action=next 自助领取，已领取用 action=complete 收口；delivered 后由插件自动派独立 verifier 复核。`,
        entry: { tool: "cluster_task", args: { action: "next", taskId } },
      };
    } else if (queueFull.counts.running > 0) {
      nextAction = {
        owner: "agent", verb: "view",
        text: `工作池有 ${queueFull.counts.running} 项在飞（活动 claim ${queueFull.activeClaimCount}）；先 view 回读租约与证据，不要重复领取。`,
        entry: { tool: "cluster_task", args: { action: "view", taskId } },
      };
    } else if (queueFull.counts.delivered > 0 && !humanDecision?.length) {
      nextAction = {
        owner: "agent", verb: "auto_verify",
        text: "工作池已无可领项；delivered 项由插件自动派出不同执行实体独立复核，verified 即收口并解锁下游，不等待真人 accepted。",
        entry: { tool: "cluster_task", args: { action: "view", taskId } },
      };
    } else if (queueFull.counts.blocked > 0 && !humanDecision?.length) {
      nextAction = {
        owner: "agent", verb: "inspect",
        text: "工作池已无可领项，blocked 项保留原因与证据；先 view 核对断点，不自动重试、不另建任务。",
        entry: { tool: "cluster_task", args: { action: "view", taskId } },
      };
    } else if (queueFull.counts.verified > 0 && !humanDecision?.length) {
      nextAction = {
        owner: "agent", verb: "next",
        text: "工作池当前没有在飞或待复核项；已 verified 的工作项已收口，无需逐项真人验收，继续推进已解锁下游或由项目负责人汇总结果。",
        entry: { tool: "cluster_task", args: { action: "next", taskId } },
      };
    }
  }
  const ownerText = owner ? `${owner.role || "owner"}:${owner.name || owner.sessionId || "?"}（${owner.state || "?"}）` : "未知";
  const evidenceText = evidence.length ? evidence.slice(0, 2).join("；") : "无";
  const gapsText = gaps.length ? gaps.slice(0, 3).join("；") : "无";
  const humanText = humanDecision?.length ? humanDecision.map((item) => item.text).join("；") : "无";
  const queueText = queueFull ? ` · 队列 open=${queueFull.counts.open} running=${queueFull.counts.running} delivered=${queueFull.counts.delivered} verified=${queueFull.counts.verified} blocked=${queueFull.counts.blocked}` : "";
  const watchText = watch?.scheduleId
    ? ` · 值守=${watch.scheduleId}（${watch.status}${watch.scheduledAt ? `，下次=${watch.scheduledAt}` : ""}；宿主周期唤醒）`
    : "";
  const text = `[${status}] ${taskId} · ${config}/${mode} · owner=${ownerText} · 证据=${evidenceText} · 缺口=${gapsText} · 待真人=${humanText}${queueText}${watchText} · 下一步（${nextAction.owner}）：${nextAction.text}`;
  const goal = String(c.taskEntry?.goal ?? c.taskSpec?.goal ?? (typeof c.objective === "string" ? c.objective : c.objective?.goal) ?? c.goal ?? "").trim().slice(0, 800);
  const doneWhen = String(c.taskEntry?.doneWhen ?? c.taskSpec?.doneWhen ?? c.doneWhen ?? "").trim().slice(0, 800);
  return { taskId, state: status, config, mode, goal, doneWhen, owner, evidence, gaps, humanDecision, nextAction, ...(queue ? { queue } : {}), ...(watch ? { watch } : {}), text };
}
