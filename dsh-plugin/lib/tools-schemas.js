/**
 * tools-schemas.js — cluster_task / cluster_team 的工具定义、参数 schema 与 description。
 *
 * schema 常量放模块顶层，工具定义构造时深拷贝（保持原 createClusterTools 每次调用返回独立
 * schema 对象的行为）；两个工具字面量对象不再留在 createClusterTools 函数体内。
 */
import { WORK_QUEUE_MAX_WORKER_LIMIT } from "./work-queue.js";
import { TASK_ACTIONS, TEAM_ACTIONS } from "./task-entry.js";
import { toolRender, TEAM_LIST_STATUS_VALUES } from "./tools-common.js";
import { executeTaskAction } from "./tools-task-dispatch.js";
import { executeTeamTool } from "./tools-team.js";

const TASK_OWNER_SCHEMA = {
  oneOf: [
    {
      type: "object",
      properties: {
        role: { type: "string" },
        sessionId: { oneOf: [{ type: "string" }, { type: "null" }] },
        name: { oneOf: [{ type: "string" }, { type: "null" }] },
        state: { oneOf: [{ type: "string" }, { type: "null" }] },
        source: { oneOf: [{ type: "string" }, { type: "null" }] },
      },
      required: ["role"],
      additionalProperties: true,
    },
    { type: "null" },
  ],
};

const TASK_NEXT_ACTION_SCHEMA = {
  oneOf: [
    {
      type: "object",
      properties: {
        owner: { type: "string" },
        verb: { type: "string" },
        text: { type: "string" },
        entry: {
          type: "object",
          properties: {
            tool: { type: "string" },
            args: { type: "object", additionalProperties: true },
          },
          required: ["tool", "args"],
          additionalProperties: true,
        },
      },
      required: ["owner", "text"],
      additionalProperties: true,
    },
    { type: "null" },
  ],
};

const TASK_HUMAN_DECISION_SCHEMA = {
  oneOf: [
    {
      type: "array",
      items: {
        type: "object",
        properties: {
          kind: { type: "string" },
          id: { oneOf: [{ type: "string" }, { type: "null" }] },
          text: { type: "string" },
        },
        required: ["kind", "text"],
        additionalProperties: true,
      },
    },
    { type: "null" },
  ],
};

const TASK_CARD_SCHEMA = {
  type: "object",
  required: ["taskId", "state", "config", "mode", "owner", "evidence", "gaps", "humanDecision", "nextAction", "text"],
  properties: {
    taskId: { type: "string" },
    state: { type: "string" },
    config: { type: "string", enum: ["single", "batch", "watch"] },
    mode: { type: "string", enum: ["auto", "gated"] },
    goal: { type: "string", description: "任务卡自身的 goal 原文（供 view 回读）" },
    doneWhen: { type: "string", description: "任务卡自身的完成标准 doneWhen（供 view 回读核对）" },
    projectGoal: { oneOf: [{ type: "string" }, { type: "null" }], description: "本工作区项目卡持久主目标 goal（定时自检以此为准）" },
    projectDoneWhen: { oneOf: [{ type: "string" }, { type: "null" }] },
    owner: TASK_OWNER_SCHEMA,
    evidence: { type: "array", items: { type: "string" } },
    gaps: { type: "array", items: { type: "string" } },
    humanDecision: TASK_HUMAN_DECISION_SCHEMA,
    nextAction: TASK_NEXT_ACTION_SCHEMA,
    watch: {
      type: "object",
      description: "watch 值守的宿主绑定摘要（scheduleId/status/timing/scheduledAt/removedAt）",
      additionalProperties: true,
    },
    text: { type: "string" },
  },
  additionalProperties: true,
};

const PROJECT_CARD_FIELD_SCHEMA = {
  key: { type: "string" },
  label: { type: "string" },
  value: { oneOf: [{ type: "string" }, { type: "number" }, { type: "null" }] },
  unit: { oneOf: [{ type: "string" }, { type: "null" }] },
  asOf: { oneOf: [{ type: "string" }, { type: "null" }] },
  evidence: { oneOf: [{ type: "string" }, { type: "null" }] },
};

const PROJECT_FUNNEL_STAGE_SCHEMA = {
  oneOf: [
    { type: "string" },
    { type: "object", additionalProperties: false, properties: PROJECT_CARD_FIELD_SCHEMA },
  ],
};

const PROJECT_NORTH_STAR_ITEM_SCHEMA = {
  oneOf: [
    { type: "string" },
    { type: "object", additionalProperties: false, properties: PROJECT_CARD_FIELD_SCHEMA },
  ],
};

const TASK_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    action: { type: "string", enum: [...TASK_ACTIONS], description: "plan=把项目规划交给规划团队（仅项目负责人）；start=交办（缺省），也可只传 planId 启用已登记 WorkPlan；list=列出本工作区任务（可选 status 过滤，缺省未终态）；view=查看一个任务，或只传 teamId 查看团队紧凑摘要与分页汇报；next=领取下一项；complete=交割一项；report=团队汇报、项目指标或项目 northStars/northStar/funnel（项目卡仅本项目在岗 primary 项目负责人，首次可创建）；stop=停止任务或本人 claim；resume=恢复本工作区暂停或非审批类阻断任务（不含真人审批关口）" },
    goal: { type: "string", description: "要什么结果（plan/start 必填；自然语言）" },
    doneWhen: { type: "string", description: "怎么算完成、如何核对（plan/start 必填）" },
    model: { type: "string", description: "可选：start 普通 single/batch 的执行模型，或 teamId 交办的本轮成员模型（\"provider/model\"）；plan/planId/schedule 不支持" },
    boundary: {
      type: "object",
      additionalProperties: false,
      description: "任务边界：writeScope 写域、maxTokens、deadlineAt 硬截止、permission（仅普通单件 start）。teamId 只接 workerLimit。普通单件 maxTokens 软告警，batch 工作池超限拒交付。",
      properties: {
        writeScope: {
          oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
          description: "可写的工作区路径或路径数组；省略即只读",
        },
        permission: { type: "string", enum: ["readonly", "workspace", "full"], description: "可选沙箱档（仅普通单件 start）：readonly 只读、workspace 工作区可写（沙箱禁 ps 勿提权重试）、full 宿主全权限执行器；团队/batch/watch 传此报错" },
        maxTokens: { type: "integer", description: "token 上限（正整数）：普通单件为软告警继续运行；batch 工作池为硬边界（领取需可计量、交付超限拒绝可 blocked 留断点）" },
        deadlineAt: { type: "string", description: "截止时间（ISO 日期时间字符串）；到点后不再领取，折算为活动墙钟硬上限" },
        workerLimit: { type: "integer", description: `本轮 worker 上限 0..${WORK_QUEUE_MAX_WORKER_LIMIT}：0=仅 Leader 本人执行；仅 batch 与 teamId 交办（含 plan）接通（≤ 团队 maxWorkers）；实际并发还受 DSH 原生 subagent 容量约束` },
      },
    },
    teamId: { type: "string", description: "可选：向现有常驻团队交办单件（start；boundary 只接 workerLimit，传 writeScope/maxTokens/deadlineAt/permission 会拒绝；可与 model 同用指定本轮成员模型；不与 items/schedule/gates/planId 同用）；plan 必填；view 只传 teamId 查团队；团队汇报仅招聘该团队的 sponsor 项目负责人会话可读" },
    planId: { type: "string", description: "可选（start）：已登记 WorkPlan 的 planId；只传 planId 启用同一个 planId 的执行任务，不能与 goal/doneWhen/items 等手写字段同传" },
    items: { type: "array", items: { type: "string" }, description: "可选：非空字符串数组。传 items 即推导为 batch 原生工作池，由本工作区 active 常驻团队 Leader 用 next 领取（需已有 active 团队）" },
    schedule: {
      type: "object", additionalProperties: false, required: ["timing"],
      description: "可选：精确 {timing:<宿主 ScheduleTiming>}，推导为 watch 并绑定宿主周期定时任务到 owner 会话；到点会周期唤醒并跑模型检查新事件，不是无事件零模型等待。创建失败本次 start 失败并回滚，stop 先删宿主任务再停。不可与 items/gates 同用。",
      properties: {
        timing: {
          type: "object", additionalProperties: false, required: ["kind"],
          description: "按 kind 精确匹配：after{after_seconds>0}；every{every_seconds>0}；at{at:非空字符串或{date,time,time_zone}}；daily{daily:{time,time_zone}}；weekly{weekly:{time,time_zone,weekdays:[1..7]}}；cron{cron:{expression,time_zone}}；rrule{rrule}。时间语法与 IANA 时区由宿主校验。",
          properties: {
            kind: { type: "string", enum: ["after", "every", "at", "daily", "weekly", "cron", "rrule"] },
            after_seconds: { type: "number", description: "kind=after 必填：正数秒" },
            every_seconds: { type: "number", description: "kind=every 必填：正数秒" },
            at: { oneOf: [{ type: "string" }, { type: "object" }], description: "kind=at 必填：非空时间字符串，或 {date,time,time_zone}" },
            daily: { type: "object", description: "kind=daily 必填：{time,time_zone}（非空字符串）" },
            weekly: { type: "object", description: "kind=weekly 必填：{time,time_zone,weekdays}，weekdays 为不重复 1..7 整数非空数组" },
            cron: { type: "object", description: "kind=cron 必填：{expression,time_zone}（非空字符串）" },
            rrule: { type: "string", description: "kind=rrule 必填：含 DTSTART 与 RRULE 的非空字符串" },
          },
        },
      },
    },
    gates: {
      type: "array", items: { type: "string", enum: ["high_risk", "project_final"] },
      description: "可选：非空真人关口数组，仅 high_risk（开工前须真人批准）与 project_final（全部工作 verified 后、最终收口前须真人批准），可并用；stage_final 不支持。真人可在项目负责人会话表达后由模型调用 cluster_user_action 批准，或到面板审批卡放行；agent 不能自签。不可与 schedule/teamId/planId 同用；items+gates 为 gated batch。",
    },
    workspaceId: { type: "string", description: "仅跨区特殊临时会话（start）：目标工作区 id。目标区已有在岗项目负责人时拒绝并指回 cluster_peer_send；目标区确无项目负责人且必须当地完成时才传它，并同时传 objective/reason/expiresAt/sponsor 与可选 writeScope；不接受 goal/doneWhen/items/teamId 等普通交办字段。普通本地交办省略。" },
    objective: { type: "string", description: "仅跨区特殊临时会话必填：这次当地工作要达成的结果。" },
    sponsor: { type: "string", description: "仅跨区特殊临时会话必填：来源项目负责人的真实 native sessionId，必须等于调用者本人的真实会话。" },
    expiresAt: { type: "string", description: "仅跨区特殊临时会话必填：到期时间（ISO-8601，必须晚于当前且不超过 24 小时）；到期自动停止。" },
    writeScope: {
      oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
      description: "仅跨区特殊临时会话：可写范围（相对目标工作区或目标区内绝对路径）；省略或 [] 即只读。",
    },
    claimId: { type: "string", description: "next 返回的 claim 凭证；complete 必填，next 可传同一 claimId 幂等回读" },
    result: { type: "string", enum: ["delivered", "blocked", "released"], description: "complete 的 outcome：delivered=交付后插件自动派不同执行实体的独立 verifier 复核（通过记 verified，非 accepted）；blocked=留原因；released=放回可领池" },
    summary: { type: "string", description: "complete 的摘要：delivered 简述结果；blocked 必填原因与断点；released 可空" },
    evidence: {
      oneOf: [
        { type: "array", items: { oneOf: [{ type: "string" }, { type: "object", additionalProperties: true }] } },
        { type: "string" },
      ],
      description: "complete 的 delivered 必填可回读证据数组（字符串或 {kind,ref,asOf}）；常驻团队 Leader 的 report kind=completed 至少一条非空 evidence 引用/指针（插件不核验路径是否存在或内容可读）；report 的项目指标用字符串证据（也可放进 metric.evidence）",
    },
    projectGoal: {
      type: "object", additionalProperties: false,
      description: "report 更新持久项目卡主目标（仅在岗 primary；写 seed.goal/doneWhen，保留已有 northStars/metric，定时自检以此为准）",
      properties: { goal: { type: "string", description: "主目标原文（1..2000字）" }, doneWhen: { type: "string", description: "可选完成标准（1..2000字）" } },
      required: ["goal"],
    },
    northStar: {
      description: "report 的主目标进度旧单值别名（仅在岗 primary 负责人；与 northStars 同义但只写 1 项）：{label,value,unit?}，label 写主目标分母名、value 写主目标完成度（如已闭环应用数），勿拿漏洞数等过程指标冒充 northStars（过程指标用 metric）。可与 funnel 同传，未给字段不清空；不与 northStars 同传，不与 metric/text 混传；已有 2–5 项时旧单字段写入会被拒绝。",
      oneOf: [
        { type: "string" },
        { type: "object", additionalProperties: false, properties: PROJECT_CARD_FIELD_SCHEMA },
      ],
    },
    northStars: {
      description: "report 的主目标进度 northStars（仅在岗 primary 负责人）：1..5 项数组，每项为字符串或 {label,value,unit?}；label 写主目标分母名、value 写主目标完成度（如已闭环应用数），勿拿漏洞数等过程指标冒充（过程指标用 metric）。整组替换本字段，未给字段不清空；不能为空数组，不能与旧 northStar 同传，不与 metric/text 混传。",
      type: "array",
      items: PROJECT_NORTH_STAR_ITEM_SCHEMA,
    },
    funnel: {
      description: "report 的项目 funnel（仅本项目在岗 primary 项目负责人）：1..12 层数组或 {title,asOf,evidence,stages:[{key,label,value,unit,asOf,evidence}]}；stage.value 可为 string/number/null；无既有项目种子时可首次创建，之后可单独仅更新本字段，未给的种子字段与已有指标不清空；不能同次混传 metric/text/team 汇报。",
      oneOf: [
        {
          type: "array",
          items: PROJECT_FUNNEL_STAGE_SCHEMA,
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["stages"],
          properties: {
            key: { oneOf: [{ type: "string" }, { type: "null" }] },
            title: { oneOf: [{ type: "string" }, { type: "null" }] },
            asOf: { oneOf: [{ type: "string" }, { type: "null" }] },
            evidence: { oneOf: [{ type: "string" }, { type: "null" }] },
            stages: {
              type: "array",
              items: PROJECT_FUNNEL_STAGE_SCHEMA,
            },
          },
        },
      ],
    },
    changedFiles: { type: "array", items: { type: "string" }, description: "complete 申报的相对路径；必须落在 writeScope 与工作区内（越界/只读声明 fail-closed）" },
    itemId: { type: "string", description: "next 可选：指定领取该工作项（仍受可领状态、资格、依赖与时限窗口约束）" },
    taskId: { type: "string", description: "任务 id（view/stop/next/complete 用；view/stop 也可传团队 assignmentId）" },
    reason: { type: "string", description: "停止原因（stop 必填，非空）；跨区特殊临时会话（start+workspaceId）必填的当地原因" },
    kind: { type: "string", enum: ["progress", "blocked", "completed"], description: "report 的团队汇报类型（项目负责人、常驻 Leader、reduce、supervisor、auditor 可用；缺省 progress）" },
    text: { type: "string", description: "report 的团队汇报正文（1..2000 字；项目负责人、常驻 Leader、reduce、supervisor、auditor 可用）" },
    abandonPendingMembers: { type: "boolean", description: "仅 report kind=completed：放弃未回成员立即收口" },
    metric: {
      type: "object",
      additionalProperties: false,
      description: "report 的项目过程指标载荷（在岗 primary 负责人提交，如漏洞数/检出数等非主目标分母完成度的指标，主目标完成度请放 northStars）：最多三项 outcomeMetrics 同 key 更新；仅存取展示不推断",
      properties: {
        key: { type: "string" }, label: { type: "string" },
        value: { oneOf: [{ type: "string" }, { type: "number" }] },
        unit: { type: "string" }, asOf: { type: "string" }, evidence: { type: "string" },
      },
      required: ["key", "label", "value", "evidence"],
    },
    key: { type: "string", description: "report 项目指标 key（未用 metric 包裹时也可平铺传）" },
    label: { type: "string", description: "report 项目指标 label" },
    value: { oneOf: [{ type: "string" }, { type: "number" }], description: "report 项目指标 value" },
    unit: { type: "string", description: "report 项目指标单位（可选）" },
    asOf: { type: "string", description: "report 项目指标时间（可选，ISO-8601）" },
    sinceSeq: { type: "integer", description: "view 拉取团队汇报时：只返回 seq 大于此值的记录" },
    limit: { type: "integer", description: "view 拉取团队汇报时：最多返回 1..50 条（缺省 20）" },
    status: { type: "string", description: "list 可选只读过滤：单个任务状态或逗号分隔（如 completed、blocked、paused、planned、running、delivered、accepted 等），或用 active 表示非 completed/cancelled；非法值报错并附合法取值。不传时只列未终态任务" },
    include_team_assignments: { type: "boolean", description: "list 可选：传 true 一并列出本工作区 running 团队 assignment 摘要（一屏看全在跑工作，默认 false）" },
  },
};

const TASK_OUTPUT_SCHEMA = {
  type: "object",
  required: ["text"],
  additionalProperties: true,
  properties: {
    text: { type: "string" },
    ok: { type: "boolean" },
    taskId: { oneOf: [{ type: "string" }, { type: "null" }] },
    state: { oneOf: [{ type: "string" }, { type: "null" }] },
    config: { oneOf: [{ type: "string", enum: ["single", "batch", "watch"] }, { type: "null" }] },
    mode: { oneOf: [{ type: "string", enum: ["auto", "gated"] }, { type: "null" }] },
    owner: TASK_OWNER_SCHEMA,
    evidence: { type: "array", items: { type: "string" } },
    gaps: { type: "array", items: { type: "string" } },
    humanDecision: TASK_HUMAN_DECISION_SCHEMA,
    nextAction: TASK_NEXT_ACTION_SCHEMA,
    tasks: { type: "array", items: TASK_CARD_SCHEMA },
    count: { type: "integer" },
    code: { type: "string" },
    status: { oneOf: [{ type: "integer" }, { type: "string" }] },
    error: { type: "string" },
    fixHints: { type: "array", items: { type: "string" } },
    warnings: { type: "array", items: { type: "string" } },
    errors: { type: "array", items: { type: "string" } },
    details: { type: "object", additionalProperties: true },
    teams: { type: "array", items: { type: "object", additionalProperties: true } },
    team: { type: "object", additionalProperties: true },
    assignment: { type: "object", additionalProperties: true },
  },
};

const TEAM_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    action: { type: "string", enum: [...TEAM_ACTIONS], description: "hire=创建常驻团队并指定 Leader；list=回本名册（缺省）；resize=调整 maxWorkers；fire=撤岗。团队方向大变或旧会话惯性重时，确认无 running 后先 stop 释放交办再 fire+hire 新 charter 干净团队（换血成本低）" },
    teamId: { type: "string", description: "团队 id（list 可选过滤；resize/fire 必填）" },
    name: { type: "string", description: "hire 必填：给常驻团队的可搜索职责名" },
    charter: { type: "string", description: "hire 必填：这个常驻团队负责什么" },
    maxWorkers: { type: "integer", description: `团队长期 worker 上限 1..${WORK_QUEUE_MAX_WORKER_LIMIT}（不含 Leader）；hire 缺省 1，resize 必填` },
    leaderName: { type: "string", description: "可选：常驻 Leader 的显示名" },
    reason: { type: "string", description: "fire 必填：撤岗原因（写清在飞工作去向）" },
    status: { type: "string", enum: [...TEAM_LIST_STATUS_VALUES], description: "list 可选：active|draining|retired|all；不传时默认只列 active 与 draining；指定 teamId 时返回该队完整详情" },
    model: { type: "string", description: "仅 hire 可选：常驻 Leader 的模型（\"provider/model\"）；list/resize/fire 不接受 model" },
  },
};

const TEAM_OUTPUT_SCHEMA = {
  type: "object", required: ["ok", "text"], additionalProperties: true,
  properties: { ok: { type: "boolean" }, text: { type: "string" } },
};

const TASK_DESCRIPTION =
  "按角色鉴权的工作闭环：负责人用 plan/start 交办、list/view 查看、report 汇报或写项目指标、stop 停止；常驻 Leader 用 next 领取、complete 交割。delivered 后由插件独立复核为 verified（非 accepted）；schedule 为到点跑模型的宿主周期唤醒。回执下一步见 nextAction.text。";

const TEAM_DESCRIPTION =
  "常驻团队管理（只供项目负责人；按真实调用者会话身份鉴权）。action=hire 创建常驻团队并指定 Leader（可传 model 指定 Leader 模型）、list 回读本工作区团队名册（默认只列 active/draining 紧凑摘要；传 teamId 或 status 查详情/历史）、resize 调整长期 maxWorkers、fire 撤岗（缺省 list）。" +
  "归属只从调用者真实工作区派生，不接受 cwd/workspaceId 参数。项目内 active/draining 团队默认上限 5（可在项目工作台按项目配置；超出当前限额返回 PROJECT_TEAM_LIMIT，retired 不占名额）；团队 maxWorkers 1..64 是显式团队编制（Leader 不占 worker 名额）；Session 内原生 subagent 实际并发由 DSH 原生容量控制。" +
  "Leader、受管成员与其他会话一律 403。向现有团队交办单件用 cluster_task action=start 传 teamId；批量用 cluster_task action=start 传 items 建原生工作池。";

function cloneSchema(value) {
  return JSON.parse(JSON.stringify(value));
}

/** 构造 cluster_task 工具定义（schema 每次新建独立副本，execute 绑定到本次 runtime）。 */
export function buildClusterTaskDefinition(runtime) {
  return {
    name: "cluster_task",
    description: TASK_DESCRIPTION,
    parameters: cloneSchema(TASK_PARAMETERS),
    output: {
      schema: cloneSchema(TASK_OUTPUT_SCHEMA),
      render: toolRender,
    },
    async execute(args = {}, exec) {
      return executeTaskAction(runtime, args, exec);
    },
  };
}

/** 构造 cluster_team 工具定义（公开面由 withPublicTeam 控制）。 */
export function buildClusterTeamDefinition(runtime) {
  return {
    name: "cluster_team",
    description: TEAM_DESCRIPTION,
    parameters: cloneSchema(TEAM_PARAMETERS),
    output: {
      schema: cloneSchema(TEAM_OUTPUT_SCHEMA),
      render: toolRender,
    },
    async execute(args = {}, exec) {
      return executeTeamTool(runtime, args, exec);
    },
  };
}

export function buildClusterDefinitions(runtime) {
  const definitions = [buildClusterTaskDefinition(runtime)];
  if (runtime.withPublicTeam) definitions.push(buildClusterTeamDefinition(runtime));
  return definitions;
}
