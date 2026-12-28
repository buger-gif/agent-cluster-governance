// Spec 0047 G8：peer canonical 工作区归一（Owner 路径 ↔ 团队 UUID）与 peer 工具描述精简。
import test from "node:test";
import assert from "node:assert/strict";
import { createPeerTools, resolveActiveLeads, publicPeer } from "../lib/peer-comm.js";
import { createPublicTools } from "../lib/public-surface.js";
import { withTempDir } from "./fake-runner.mjs";

const PEER_NOW = Date.parse("2026-12-24T10:00:00.000Z");

function makeEngine(dir) {
  const calls = [];
  const owners = [
    { workspaceId: "/ws/a", role: "primary", entry: { projectOwnerId: "po-owner-a", sessionId: "s-owner-a", state: "active", agentName: "A 负责人", expiresAt: "2099-01-01T00:00:00.000Z" } },
  ];
  const teamRows = [
    {
      leadId: "team:t1", teamId: "t1", campaignId: null, nodeId: null, title: "交付组",
      role: "lead", teamSize: 2, status: "active", workspaceId: "uuid-a", sessionId: "s-team-leader", supervisorSessionId: null,
    },
  ];
  const engine = {
    store: { dir },
    projectOwners: { activeEntries: () => owners },
    listPersistentTeamLeaders: () => teamRows,
    list: () => [],
    get: () => null,
    teamList: () => [{ id: "t1", workspaceId: "uuid-a", workspacePath: "/ws/a", status: "active", leader: { sessionId: "s-team-leader" } }],
    async steerSession(sessionId, payload) { calls.push({ sessionId, payload }); return { delivered: true }; },
  };
  return { engine, calls, owners, teamRows };
}

test("G8：Owner workspaceId 为路径、团队 workspaceId 为 UUID 但映射同一目录时，peer 目录互见且发送不报 peer_cross_workspace", async () => {
  const tmp = withTempDir("ac-b0-peer-");
  try {
    const { engine, calls } = makeEngine(tmp.dir);
    const tools = Object.fromEntries(createPeerTools({ engine, stateDir: tmp.dir, now: () => PEER_NOW }).map((entry) => [entry.name, entry]));
    // Owner 目录能看到同区 active 常驻团队 Leader
    const ownerDir = await tools.cluster_peers.execute({}, { agent: { id: "s-owner-a" } });
    assert.equal(ownerDir.ok, true, JSON.stringify(ownerDir));
    const leadPeer = ownerDir.peers.find((peer) => peer.role === "lead" && peer.teamId === "t1");
    assert.ok(leadPeer, "Owner cluster_peers 应看到同区 active 团队 Leader");
    assert.equal(leadPeer.leadId, "team:t1");

    // 常驻团队 Leader 目录能看到 Owner（同区 canonical 相等）
    const leadDir = await tools.cluster_peers.execute({}, { agent: { id: "s-team-leader" } });
    assert.equal(leadDir.ok, true, JSON.stringify(leadDir));
    const ownerPeer = leadDir.peers.find((peer) => peer.role === "projectOwner");
    assert.ok(ownerPeer, "团队 Leader 应看到同区 Owner");
    assert.match(ownerPeer.leadId, /^projectOwner:po-owner-a:/);

    // 双向发送通过 peerReachable（不报 peer_cross_workspace）
    const ownerSend = await tools.cluster_peer_send.execute({ toLeadId: "team:t1", kind: "ask", text: "只读核对，请回执" }, { agent: { id: "s-owner-a" } });
    assert.equal(ownerSend.ok, true, JSON.stringify(ownerSend));
    assert.equal(calls.at(-1).sessionId, "s-team-leader");
    const leadSend = await tools.cluster_peer_send.execute({ toLeadId: ownerPeer.leadId, kind: "receipt", text: "已核对" }, { agent: { id: "s-team-leader" } });
    assert.equal(leadSend.ok, true, JSON.stringify(leadSend));
    assert.equal(calls.at(-1).sessionId, "s-owner-a");
    assert.equal(ownerSend.code === "peer_cross_workspace" || leadSend.code === "peer_cross_workspace", false);

    // 内部记录不新增公开字段；publicPeer 输出形状不变
    const leads = resolveActiveLeads(engine, PEER_NOW);
    const ownerRecord = leads.find((lead) => lead.role === "projectOwner");
    const leadRecord = leads.find((lead) => lead.role === "lead");
    assert.equal("workspaceKey" in ownerRecord, false);
    assert.equal("workspaceKey" in leadRecord, false);
    assert.deepEqual(Object.keys(ownerRecord).sort(), [
      "campaignId", "leadId", "nodeId", "ownerKind", "role", "sessionId", "status", "supervisorSessionId", "teamSize", "title", "workspaceId",
    ].sort());
    assert.deepEqual(Object.keys(publicPeer(ownerRecord)).sort(), ["leadId", "ownerKind", "role", "status", "title", "workspaceId"].sort());
    assert.deepEqual(Object.keys(publicPeer(leadRecord)).sort(), ["leadId", "role", "status", "teamId", "teamSize", "title"].sort());

    // 原有跨区规则不变：Owner 仍不可跨区联系非 Owner 的团队 Leader
    const otherDir = await tools.cluster_peers.execute({}, { agent: { id: "s-owner-b" } });
    assert.equal(otherDir.ok, false, "同工作区外无 owner 记录时不凭空造目录");
  } finally {
    tmp.cleanup();
  }
});

test("G10：cluster_peers / cluster_peer_send 顶层 description 各 ≤260 字，保留边界且去掉内部实现细节", () => {
  const peerTools = createPeerTools({ engine: {}, now: () => PEER_NOW });
  for (const name of ["cluster_peers", "cluster_peer_send"]) {
    const description = peerTools.find((tool) => tool.name === name).description;
    assert.ok(description.length <= 260, `${name} description 长度 ${description.length} > 260`);
    assert.doesNotMatch(description, /exec\.agent|PEM|comm-journal/);
    assert.match(description, /cluster_peers|leadId/);
    assert.match(description, /审批|授权/);
    assert.match(description, /密钥|凭据|exploit/);
    assert.match(description, /工作id:nodeId/);
    assert.match(description, /team:<teamId>/);
    assert.match(description, /常驻团队/);
    assert.match(description, /同工作区 active peer/);
  }
  const sendDescription = peerTools.find((tool) => tool.name === "cluster_peer_send").description;
  assert.match(sendDescription, /同工作区 active peer 之间可直接协调/);
  assert.match(sendDescription, /kind=ask/);
  assert.match(sendDescription, /leadId/);

  const publicTools = createPublicTools({ engine: {}, version: "test" });
  for (const name of ["cluster_peers", "cluster_peer_send"]) {
    const description = publicTools.find((tool) => tool.name === name).description;
    assert.ok(description.length <= 260, `${name} 公开 description 长度 ${description.length} > 260`);
    assert.doesNotMatch(description, /exec\.agent|PEM|comm-journal/);
  }
  // 公开 cluster_peers 需覆盖目录与 inbox 两种 action，并保留非审批/授权边界
  const publicPeers = publicTools.find((tool) => tool.name === "cluster_peers").description;
  assert.match(publicPeers, /directory/);
  assert.match(publicPeers, /inbox/);
  assert.match(publicPeers, /不是审批|非审批|授权/);
});
