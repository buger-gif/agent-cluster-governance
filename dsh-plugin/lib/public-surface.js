/**
 * 0044 §5.3 的唯一公开工具面：cluster_task / cluster_team / cluster_peers / cluster_peer_send。
 *
 * 内部仍复用既有引擎、team-report.js、peer-comm.js（同一 journal / 账本 / 回执），
 * 不另建存储，也不在宿主注册旧的 cluster_* 工具或 /cluster 命令。
 * cluster_peers 合并原 peer 目录与收件：action 缺省 directory，action=inbox 只读抽检抄送收件箱。
 */
import { createClusterTools, withClusterStanddownGate } from "./tools.js";
import { createPeerTools } from "./peer-comm.js";
import { attachTempWorkspaceSessions } from "./temp-workspace-session.js";

export const PUBLIC_TOOL_NAMES = Object.freeze([
  "cluster_task",
  "cluster_team",
  "cluster_peers",
  "cluster_peer_send",
]);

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
 * 构造宿主唯一应注册的 4 个公开工具。每个工具都走全工具停机闸；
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
  return [
    task,
    team,
    peers,
    withClusterStanddownGate(send, engine),
  ];
}
