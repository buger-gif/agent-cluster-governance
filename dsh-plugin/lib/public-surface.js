/**
 * 0044 §5.3 的唯一公开工具面：cluster_task / cluster_team / cluster_user_action /
 * cluster_peers / cluster_peer_send。
 *
 * 内部仍复用既有引擎、team-report.js、peer-comm.js（同一 journal / 账本 / 回执），
 * 不另建存储，也不在宿主注册旧的 cluster_* 工具或 /cluster 命令。
 * cluster_peers 合并原 peer 目录与收件：action 缺省 directory，action=inbox 只读抽检抄送收件箱。
 */
import { createClusterTools, withClusterStanddownGate } from "./tools.js";
import { toolRender } from "./tools-common.js";
import { createPeerTools } from "./peer-comm.js";
import { attachTempWorkspaceSessions } from "./temp-workspace-session.js";
import { PROJECT_OWNER_USER_ACTION_NAMES } from "./project-owner-conversation.js";

export const PUBLIC_TOOL_NAMES = Object.freeze([
  "cluster_task",
  "cluster_team",
  "cluster_user_action",
  "cluster_peers",
  "cluster_peer_send",
]);

const USER_ACTION_DESCRIPTION =
  "项目负责人代表用户执行人工裁决与任务控制（仅项目负责人可用）。只有你判断用户本轮消息明确要求对应动作时才调用；" +
  "用户说“同意/放行/已读/取消/好”等短句时，结合本轮上下文自行判断动作与目标，不要做关键词匹配。" +
  "引擎核验本轮确有宿主原生用户消息，记录你写的 intent（对用户意图的转述）与消息 id 后执行；" +
  "无真实用户消息、目标有歧义、缺必要参数会拒绝，此时应向用户澄清，不要猜测或改用旧消息。" +
  "action：approve=同意/批准（gate/taskId/requestId 指定目标，可带 scope）；approve_scope=带范围批准；" +
  "answer=回答待决问题（用 effect 或 optionId 提交结构化选择，answer 仅作原话记录/精确选项匹配，引擎不按文本猜 effect）；" +
  "ack_report=确认收到汇报；accept_delivery=验收通过；reject_delivery=拒收；" +
  "pause/resume_campaign/cancel/retry/archive/unarchive/abandon=任务控制；" +
  "add_constraint/adjust_budget/capacity/project_parallelism/model_tier/model_clear/reset_values/reset_rules=约束与配置；" +
  "revoke_project_owner=撤销/更任当前在岗项目负责人名册身份（reason 必填；缺省本人；工作区须本人在岗）；" +
  "rebind_supervisor=把一条任务换绑给该工作区当前在岗 primary 项目负责人（taskId 指定任务；sessionId 缺省当前会话）。";

const USER_ACTION_OUTPUT_SCHEMA = {
  type: "object", required: ["ok", "text"], additionalProperties: true,
  properties: {
    ok: { type: "boolean" },
    text: { type: "string" },
    action: { type: "string" },
    code: { type: "string" },
    status: { oneOf: [{ type: "integer" }, { type: "string" }] },
    error: { type: "string" },
    campaignId: { oneOf: [{ type: "string" }, { type: "null" }] },
  },
};

const USER_ACTION_RESULT_FIELDS = Object.freeze([
  "action", "code", "status", "error", "campaignId", "requestId", "gate", "reportId",
  "questionId", "effect", "reason", "resumed", "changed", "alreadyAcked", "lifecyclePending",
  "ledgerRecorded", "intent", "humanMessageId", "turn", "via", "model", "tier", "nextAction",
  "effectiveK", "capacity", "workspaceId", "limit", "previousLimit", "previousConfigured",
  "configured", "updatedAt", "updatedBy", "projectCapacity", "before", "after", "budget",
  "actorKind", "principalId", "revision", "kind", "unblocked", "reblocked", "unblockedFrom",
  "hardTripCleared", "scope", "field", "fixHints", "details", "overrides", "resumedTotal",
  "accepted", "delivery", "duplicate", "ledgerError", "softExceeded", "observation",
  "role", "revoked", "supervisor", "previous", "generation", "epoch", "seq",
]);

/** 工具输出必须是 lossless JSON：只挑有界、可序列化的字段，剔除 undefined/函数/循环引用。 */
function losslessUserActionResult(result, text) {
  const source = result && typeof result === "object" ? result : {};
  const out = { ok: source.ok === true, text: String(text || "") };
  for (const key of USER_ACTION_RESULT_FIELDS) {
    const value = source[key];
    if (value === undefined || typeof value === "function" || typeof value === "symbol") continue;
    try {
      const serialized = JSON.stringify(value);
      if (serialized === undefined) continue;
      out[key] = JSON.parse(serialized);
    } catch { /* 无法无损序列化的字段不进入模型可见输出 */ }
  }
  return out;
}

function buildProjectOwnerUserActionTool(engine) {
  return {
    name: "cluster_user_action",
    description: USER_ACTION_DESCRIPTION,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action", "intent"],
      properties: {
        action: {
          type: "string", enum: [...PROJECT_OWNER_USER_ACTION_NAMES],
          description: "要执行的人工动作（只有用户本轮明确要求时才调用）",
        },
        intent: { type: "string", description: "你理解到的用户本轮意图（必填；会写入账本，便于核对）" },
        taskId: { type: "string", description: "任务 id；多数任务动作的目标，无目标时仅候选唯一才生效" },
        gate: { type: "string", description: "审批关口名（如 high_risk / project_final）；approve* 可用" },
        requestId: { type: "string", description: "待批请求 id；approve* 可用" },
        reportId: { type: "string", description: "汇报 id；ack_report 的目标" },
        questionId: { type: "string", description: "待决问题 id；answer 的目标" },
        optionId: { type: "string", description: "问题选项 id；answer 的结构化选择之一（与 effect 至少给一个，或 answer 精确等于选项 id/label）" },
        effect: { type: "string", enum: ["approve", "revise", "abandon"], description: "问题输出 effect；answer 的结构化选择（模型理解用户意图后提交，引擎不按文本猜）" },
        answer: { type: "string", description: "用户回答/原话记录；可单独用于精确匹配选项 id/label，非精确匹配会被拒绝" },
        scope: { type: "string", description: "批准范围；approve_scope 必填，approve 也接受" },
        reason: { type: "string", description: "原因/备注；cancel、abandon、reject_delivery、adjust_budget、revoke_project_owner 可用（撤销时必填）" },
        text: { type: "string", description: "约束文本；add_constraint 必填（approve_scope 也可用它传范围）" },
        model: { type: "string", description: "模型显示名或 provider/model；model_tier/model_clear 必填" },
        tier: { type: "integer", enum: [1, 2, 3], description: "模型强度 1-3；model_tier 必填" },
        maxTotalTokens: { type: "integer", minimum: 0, description: "token 软上限正整数；0 表示取消（adjust_budget）" },
        maxWallMs: { type: "integer", minimum: 1, description: "墙钟硬上限毫秒（adjust_budget）" },
        effectiveK: { type: "integer", minimum: 1, maximum: 4096, description: "全局并行度 1..4096；capacity 必填" },
        workspaceId: { type: "string", description: "工作区稳定 id；project_parallelism 必填；revoke_project_owner 可选（缺省当前在岗工作区）" },
        sessionId: { type: "string", description: "会话 id；revoke_project_owner 指定要撤销的负责人（缺省当前会话）；rebind_supervisor 指定接手会话（缺省当前会话）" },
        projectOwnerId: { type: "string", description: "项目负责人名册 id；revoke_project_owner 可选" },
        role: { type: "string", enum: ["primary", "temp"], description: "项目负责人名册角色；revoke_project_owner 可选" },
        limit: { type: "integer", minimum: 1, description: "项目默认并行度限额；project_parallelism 必填" },
      },
    },
    output: {
      schema: USER_ACTION_OUTPUT_SCHEMA,
      render: toolRender,
    },
    async execute(args = {}, exec = {}) {
      if (!engine || typeof engine.executeProjectOwnerUserAction !== "function") {
        const error = "人工动作入口未就绪";
        return { ok: false, code: "user_action_unavailable", status: 503, error, text: `未执行：${error}` };
      }
      try {
        const result = await engine.executeProjectOwnerUserAction({
          agent: exec?.agent || null, args, toolCallId: exec?.callId || null,
        });
        const action = result?.action || (typeof args?.action === "string" ? args.action : "人工动作");
        const text = typeof result?.text === "string" && result.text
          ? result.text
          : result?.ok === true
            ? `已按用户本轮授权执行 ${action}${result?.campaignId ? `（任务 ${result.campaignId}）` : ""}。`
            : `未执行 ${action}：${result?.error || result?.code || "未知错误"}`;
        return losslessUserActionResult(result, text);
      } catch (error) {
        const message = String(error?.message || error).slice(0, 300);
        return {
          ok: false, code: error?.code || "user_action_failed",
          status: Number.isInteger(error?.status) ? error.status : 503,
          error: message, text: `未执行人工动作：${message}`,
        };
      }
    },
  };
}

function mergedPeersTool(peers, inbox) {
  const directorySchema = peers?.output?.schema || { type: "object", properties: {} };
  const inboxSchema = inbox?.output?.schema || { type: "object", properties: {} };
  const mergedProperties = {
    ...(directorySchema.properties || {}),
    ...(inboxSchema.properties || {}),
  };
  return {
    name: "cluster_peers",
    description:
      "cluster_peers 受限目录与抄送收件箱（按真实调用者会话鉴权，不信参数自述）。默认 action=directory：列出在岗项目负责人、运行中节点 lead（工作id:nodeId）、active 常驻团队 Leader（team:<teamId>）与 supervisor 节点；action=inbox 拉取直发或抄送给本 lead 消息（sinceSeq/limit/kind/status），不推送不唤醒。只做只读协调/证据信息，不是审批、验收或授权；发消息用 cluster_peer_send。",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: {
          type: "string", enum: ["directory", "inbox"],
          description: "可选：directory=可查 active lead 与在岗负责人目录（缺省）；inbox=只读拉取直发给本 lead/会话或 CC 含本会话的 peer 消息（含投递状态与时间）",
        },
        sinceSeq: { type: "integer", description: "仅 inbox：可选，只返回 seq 大于此值的条目（默认 0；用上次 nextSeq 续拉）" },
        limit: { type: "integer", description: "仅 inbox：可选，本次最多返回 1..50 条（默认 20）" },
        kind: { type: "string", enum: ["ask", "handoff", "receipt", "notice"], description: "仅 inbox：可选，按 kind 过滤" },
        status: { type: "string", enum: ["pending", "delivered", "failed"], description: "仅 inbox：可选，按投递状态过滤" },
      },
    },
    output: {
      schema: {
        type: "object", required: ["ok", "text"], additionalProperties: true,
        properties: { ...mergedProperties, ok: { type: "boolean" }, text: { type: "string" } },
      },
      render: (args, value) => {
        // 合并工具也必须保留原目录/收件箱的模型可见渲染：目录的 peer leadId
        // 是 cluster_peer_send 唯一的合法 toLeadId，不能只留一句数量摘要。
        const action = args?.action === "inbox" ? inbox : peers;
        if (typeof action?.output?.render === "function") return action.output.render(args || {}, value);
        return [{ type: "text", text: typeof value?.text === "string" ? value.text : JSON.stringify(value ?? null) }];
      },
    },
    async execute(args = {}, exec = {}) {
      const input = args && typeof args === "object" && !Array.isArray(args) ? args : {};
      const action = input.action === undefined || input.action === null ? "directory" : String(input.action).trim().toLowerCase();
      if (action !== "directory" && action !== "inbox") {
        return {
          ok: false, code: "peer_invalid_args", status: 422,
          error: `未知 action：${JSON.stringify(input.action)}；cluster_peers 只接受 directory（缺省）或 inbox。`,
          text: `读取 peer 失败：未知 action ${JSON.stringify(input.action)}；只接受 directory 或 inbox。`,
        };
      }
      const { action: _action, ...rest } = input;
      if (action === "directory") {
        const extra = Object.keys(rest).filter((key) => rest[key] !== undefined);
        if (extra.length) {
          return {
            ok: false, code: "peer_invalid_args", status: 422,
            error: `directory 不接受 ${extra.join("、")}；收件箱请用 action=inbox 传 sinceSeq/limit/kind/status。`,
            text: `读取 peer 目录失败：directory 不接受 ${extra.join("、")}。`,
          };
        }
        return peers.execute({}, exec);
      }
      return inbox.execute(rest, exec);
    },
  };
}

/**
 * 构造宿主唯一应注册的 5 个公开工具。每个工具都走全工具停机闸；
 * cluster_task/cluster_team 由 createClusterTools 统一 touchProjectOwner，peer 工具不带项目负责人动作。
 */
export function createPublicTools({
  engine, version, resolveActor = null, runtimeInfo = null, onProjectOwnerSessionActivated = null,
  stateDir = null, now = undefined, randomId = undefined,
} = {}) {
  // 0045 §6：跨区特殊临时会话服务随公开工具面创建并挂到 engine.tempWorkspaceSessions，
  // engine supervisor tick 负责到期停止与结果回传；它不写项目负责人名册/团队/任务台账。
  const tempWorkspaceSessions = attachTempWorkspaceSessions({ engine, stateDir, now, randomId });
  const base = createClusterTools({
    engine, version, resolveActor, runtimeInfo, onProjectOwnerSessionActivated,
    stateDir, now, randomId, withPublicTeam: true, tempWorkspaceSessions,
  });
  const task = base.find((definition) => definition?.name === "cluster_task");
  const team = base.find((definition) => definition?.name === "cluster_team");
  if (!task || !team) throw new Error("public surface: cluster_task/cluster_team definitions missing");
  const peerTools = createPeerTools({ engine, stateDir, now, randomId });
  const directory = peerTools.find((definition) => definition?.name === "cluster_peers");
  const send = peerTools.find((definition) => definition?.name === "cluster_peer_send");
  const inbox = peerTools.find((definition) => definition?.name === "cluster_peer_inbox");
  if (!directory || !send || !inbox) throw new Error("public surface: peer tools missing");
  const peers = withClusterStanddownGate(mergedPeersTool(directory, inbox), engine);
  const userAction = withClusterStanddownGate(buildProjectOwnerUserActionTool(engine), engine);
  return [
    task,
    team,
    userAction,
    peers,
    withClusterStanddownGate(send, engine),
  ];
}
