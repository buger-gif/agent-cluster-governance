/**
 * 简短 ROLE_RULES：角色 → 可用的 cluster_task action、cluster_team action、peer 能力、
 * 节点会话可放行的原生工具。schema/guard、node-surface 与测试共用这一份，不另存角色清单。
 * 这里不保存上下文正文、版本或持久状态。
 */
const LEAD_RULE = Object.freeze({
  task: ["list", "view", "next", "complete", "report", "stop"],
  team: [], peers: true, peerSend: true, native: ["subagent", "send_message", "list_agents"],
});
const CAMPAIGN_LEAD_RULE = Object.freeze({ ...LEAD_RULE, task: ["list", "view", "report"] });
export const ROLE_RULES = Object.freeze({
  projectOwner: Object.freeze({
    task: ["plan", "start", "list", "view", "report", "stop", "resume"],
    team: ["hire", "list", "resize", "fire"],
    peers: true,
    peerSend: true,
    humanActions: true,
    native: [],
  }),
  leader: LEAD_RULE,
  campaignLead: CAMPAIGN_LEAD_RULE,
  worker: Object.freeze({
    task: [], team: [], peers: false, peerSend: false, native: [],
  }),
  verifier: Object.freeze({
    task: [], team: [], peers: false, peerSend: false, native: [],
  }),
  reduce: Object.freeze({
    task: ["list", "view", "report"], team: [], peers: false, peerSend: false, native: [],
  }),
  supervisor: Object.freeze({
    task: ["list", "view", "report"], team: [], peers: false, peerSend: true, native: [],
  }),
  auditor: Object.freeze({
    task: ["list", "view", "report"], team: [], peers: false, peerSend: false, native: [],
  }),
});

const ROLE_BY_KIND = Object.freeze({
  unit: "worker",
  verify: "verifier",
  integrate: "reduce",
  reduce: "reduce",
  cell: "reduce",
  audit: "auditor",
  supervisor: "supervisor",
  lead: "leader",
});

/** 节点已声明的 kind/teamRole → 规则角色；未知节点按最窄的 worker 处理。 */
export function roleForNode(node) {
  if (!node || typeof node !== "object") return "worker";
  if (node.teamRole === "lead" || node.kind === "lead") return "campaignLead";
  return ROLE_BY_KIND[node.kind] || "worker";
}

export function roleRule(role) {
  return typeof role === "string" && Object.prototype.hasOwnProperty.call(ROLE_RULES, role)
    ? ROLE_RULES[role]
    : null;
}

export function taskAllowed(role, action) {
  const rule = roleRule(role);
  return rule ? rule.task.includes(String(action || "").trim().toLowerCase()) : false;
}

export function teamAllowed(role, action) {
  const rule = roleRule(role);
  return rule ? rule.team.includes(String(action || "").trim().toLowerCase()) : false;
}

/** 该角色节点会话可放行的工具名（不包含 inherited 工具面里没被 deny 的普通读写工具）。 */
export function nodeVisibleTools(role) {
  const rule = roleRule(role);
  if (!rule) return [];
  const tools = [...rule.native];
  if (rule.task.length) tools.push("cluster_task");
  if (rule.team.length) tools.push("cluster_team");
  if (rule.humanActions) tools.push("cluster_user_action");
  if (rule.peers) tools.push("cluster_peers");
  if (rule.peerSend) tools.push("cluster_peer_send");
  return tools;
}

export default ROLE_RULES;
