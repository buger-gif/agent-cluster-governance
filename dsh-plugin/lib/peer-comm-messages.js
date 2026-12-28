/** peer-comm-messages.js — peer 目标不可达时的角色化错误文案（supervisor 无目录权限）。 */

export function peerTargetUnavailableText(sender) {
  const senderIsSupervisor = sender.role === "supervisor";
  if (senderIsSupervisor) {
    return {
      error: "toLeadId 不是当前 active 的受管 peer（已结束/角色不在目录/无 session/不在可联系范围中）；supervisor 无 cluster_peers 目录查询权限，请使用监督任务说明/上下文中给定的负责人 leadId，不猜测或枚举；目标确实失效时向交办方报告",
      nextAction: "使用监督任务说明/上下文中给定的负责人 leadId 重试；目标已结束、越权或不在可联系范围时向交办方报告，不自行枚举或猜测 leadId。",
    };
  }
  return {
    error: "toLeadId 不是当前 active 的受管 peer（已结束/角色不在目录/无 session/不在可联系范围中）；请重新 cluster_peers 获取最新目录；若对方不是集群治理 active peer（如普通外部会话）或你只有对方 sessionId，可改用原生 session_send 发消息",
    nextAction: "用 cluster_peers 刷新目录重试；若目标不在目录或只有对方 sessionId（非集群治理普通会话），改用 session_send。",
  };
}
