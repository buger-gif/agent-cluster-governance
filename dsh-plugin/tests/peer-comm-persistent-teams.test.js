/**
 * peer-comm-persistent-teams.test.js — active 常驻团队 leader 并入 peer 目录的聚焦回归。
 * 覆盖：目录同工作区可见/跨区排除/不泄露 sessionId、campaign 目录形状不变、
 * persistent↔campaign / persistent↔persistent 直连（沿用 steerSession、null campaign 字段）、
 * journal 最小字段与 cc、self 排除、畸形/冲突记录 fail-closed 跳过。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PEER_JOURNAL_FILENAME, buildPeerMessage, createPeerTools, publicPeer, readCommJournal,
  resolveActiveLeads,
} from "../lib/peer-comm.js";

const JOURNAL = PEER_JOURNAL_FILENAME;

function camp(id, {
  workspaceId = "ws-a", status = "running", supervisor = `project-owner-${id}`, nodes = [], ...rest
} = {}) {
  return {
    id,
    title: `Campaign ${id}`,
    status,
    workspaceId,
    supervisor: supervisor === null ? null : { sessionId: supervisor },
    nodes,
    ...rest,
  };
}

function lead(id, { sessionId = `sess-${id}`, title = `Lead ${id}`, teamSize = 2, ...rest } = {}) {
  return {
    id, title, kind: "unit", teamRole: "lead", teamSize, status: "running", sessionId, ...rest,
  };
}

/** engine.listPersistentTeamLeaders() 约定形状的 active 常驻团队记录。 */
function team(id, over = {}) {
  return {
    leadId: `team:${id}`,
    teamId: id,
    campaignId: null,
    nodeId: null,
    title: `Team ${id}`,
    role: "lead",
    teamSize: 2,
    status: "active",
    workspaceId: "ws-a",
    sessionId: `sess-team-${id}`,
    supervisorSessionId: null,
    ...over,
  };
}

/** 最小 fake engine：保留 campaign 目录语义，并注入常驻团队名册与 steerSession 桩。 */
function makeFakeEngine({
  campaigns = [], teams = [], dir = null, listTeams = null, steer = null,
} = {}) {
  const map = new Map(campaigns.map((c) => [c.id, c]));
  const calls = { steer: [], ensureWritable: [] };
  const engine = {
    store: dir ? { dir } : {},
    calls,
    list() {
      return [...map.values()]
        .filter((c) => c.archived !== true)
        .map((c) => ({
          id: c.id, status: c.status, workspaceId: c.workspaceId, archived: c.archived === true,
        }));
    },
    get(id) {
      const c = map.get(id);
      return c ? JSON.parse(JSON.stringify(c)) : null;
    },
    workspaceIdOf(c) {
      return c?.workspaceId ?? c?.workspace?.id ?? c?.workspace?.path ?? null;
    },
    ensureWritable(action) {
      calls.ensureWritable.push(action);
    },
    async steerSession(sessionId, payload) {
      calls.steer.push({ sessionId, payload });
      if (steer) return steer(sessionId, payload);
      return { delivered: true, via: "steer" };
    },
  };
  engine.listPersistentTeamLeaders = typeof listTeams === "function"
    ? listTeams
    : () => teams.map((row) => (
      row && typeof row === "object" && !Array.isArray(row) ? { ...row } : row));
  return { engine, calls };
}

const exec = (sessionId) => ({ agent: { sessionId } });
function toolkit(engine, opts = {}) {
  return Object.fromEntries(createPeerTools({ engine, ...opts }).map((tool) => [tool.name, tool]));
}
function send(tools, sessionId, args) {
  return tools.cluster_peer_send.execute(args, exec(sessionId));
}

test("常驻团队并入目录：同工作区可见、无 sessionId、跨区排除；campaign 目录形状不变", async () => {
  const { engine } = makeFakeEngine({
    campaigns: [
      camp("c-a", {
        supervisor: "project-owner-a",
        nodes: [lead("l1", { sessionId: "s-a1", title: "Alpha lead", teamSize: 3 })],
      }),
      camp("c-b", { supervisor: "project-owner-b", nodes: [lead("l1", { sessionId: "s-b1", title: "Beta lead" })] }),
      camp("c-ws-z", { workspaceId: "ws-z", supervisor: "project-owner-z", nodes: [lead("l1", { sessionId: "s-z1" })] }),
    ],
    teams: [
      team("alpha", { workspaceId: "ws-a", sessionId: "sess-team-alpha", title: "Alpha Team", teamSize: 4 }),
      team("beta", { workspaceId: "ws-a", sessionId: "sess-team-beta", title: "Beta Team" }),
      team("zeta", { workspaceId: "ws-z", sessionId: "sess-team-zeta" }),
    ],
  });
  const tools = toolkit(engine);

  const internal = resolveActiveLeads(engine);
  assert.deepEqual(
    internal.map((row) => row.leadId),
    ["c-a:l1", "c-b:l1", "c-ws-z:l1", "team:alpha", "team:beta", "team:zeta"],
    "campaign lead 保持原序，常驻团队作为合法记录追加",
  );
  const campaignLead = internal.find((row) => row.leadId === "c-a:l1");
  assert.deepEqual(Object.keys(campaignLead).sort(), [
    "campaignId", "leadId", "nodeId", "role", "sessionId", "status", "supervisorSessionId",
    "teamSize", "title", "workspaceId",
  ]);
  assert.equal(campaignLead.supervisorSessionId, "project-owner-a");
  assert.deepEqual(internal.find((row) => row.leadId === "team:alpha"), {
    leadId: "team:alpha",
    teamId: "alpha",
    campaignId: null,
    nodeId: null,
    title: "Alpha Team",
    role: "lead",
    teamSize: 4,
    status: "active",
    workspaceId: "ws-a",
    sessionId: "sess-team-alpha",
    supervisorSessionId: null,
  });

  // campaign lead 对外输出保持逐键/逐值不变（键序也保持既有实现）。
  assert.equal(
    JSON.stringify(publicPeer(campaignLead)),
    '{"leadId":"c-a:l1","title":"Alpha lead","role":"lead","teamSize":3,"status":"running","campaignId":"c-a","nodeId":"l1"}',
  );

  // 常驻团队 caller：self 是常驻团队最小形状；peers 同时含同区 campaign 与其他常驻团队。
  const teamView = await tools.cluster_peers.execute({}, exec("sess-team-alpha"));
  assert.equal(teamView.ok, true);
  assert.equal(teamView.workspaceId, "ws-a");
  assert.deepEqual(teamView.self, {
    leadId: "team:alpha", teamId: "alpha", title: "Alpha Team",
    role: "lead", teamSize: 4, status: "active",
  });
  assert.deepEqual(teamView.peers.map((p) => p.leadId).sort(), ["c-a:l1", "c-b:l1", "team:beta"]);
  assert.equal(teamView.count, 3);
  const teamPeer = teamView.peers.find((p) => p.leadId === "team:beta");
  assert.deepEqual(Object.keys(teamPeer).sort(), ["leadId", "role", "status", "teamId", "teamSize", "title"]);
  assert.equal(teamPeer.status, "active");
  assert.deepEqual(teamView.peers.find((p) => p.leadId === "c-a:l1"), {
    leadId: "c-a:l1", title: "Alpha lead", role: "lead", teamSize: 3,
    status: "running", campaignId: "c-a", nodeId: "l1",
  });
  assert.equal(teamView.peers.some((p) => p.workspaceId !== undefined), false, "目录项不暴露 workspaceId");
  const serialized = JSON.stringify(teamView);
  assert.equal(serialized.includes("sessionId"), false);
  assert.equal(serialized.includes("sess-team"), false);
  assert.equal(serialized.includes("project-owner-"), false);

  // campaign caller 也能看到同区常驻团队，但 self 仍保持 campaign 形状。
  const campaignView = await tools.cluster_peers.execute({}, exec("s-b1"));
  assert.equal(campaignView.ok, true);
  assert.deepEqual(campaignView.self, {
    leadId: "c-b:l1", title: "Beta lead", role: "lead", teamSize: 2,
    status: "running", campaignId: "c-b", nodeId: "l1",
  });
  assert.deepEqual(campaignView.peers.map((p) => p.leadId).sort(), ["c-a:l1", "team:alpha", "team:beta"]);
  assert.equal(campaignView.peers.every((p) => !("sessionId" in p)), true);

  // 跨 workspace 的常驻团队 caller 只看到本区 lead，看不到 ws-a 的任何条目。
  const zetaView = await tools.cluster_peers.execute({}, exec("sess-team-zeta"));
  assert.equal(zetaView.ok, true);
  assert.equal(zetaView.self.leadId, "team:zeta");
  assert.deepEqual(zetaView.peers.map((p) => p.leadId), ["c-ws-z:l1"]);
});

test("cluster_peers 的模型可见渲染列出 peer 的 leadId 与字段，且不泄漏 sessionId", async () => {
  const { engine } = makeFakeEngine({
    campaigns: [
      camp("c-a", { supervisor: "project-owner-a", nodes: [lead("l1", { sessionId: "s-a1" })] }),
    ],
    teams: [
      team("alpha", { workspaceId: "ws-a", sessionId: "sess-team-alpha" }),
      team("beta", { workspaceId: "ws-a", sessionId: "sess-team-beta" }),
    ],
  });
  const tools = toolkit(engine);
  const view = await tools.cluster_peers.execute({}, exec("sess-team-alpha"));
  assert.equal(view.ok, true);
  const rendered = tools.cluster_peers.output.render({}, view).map((part) => part.text).join("\n");
  for (const peer of view.peers) {
    assert.ok(rendered.includes(peer.leadId), `模型调用后必须看得到可发送的 leadId：${peer.leadId}`);
  }
  assert.ok(rendered.includes("team:beta"));
  assert.ok(rendered.includes("c-a:l1"));
  assert.equal(rendered.includes("sess-team"), false, "可见文本也不得泄漏 sessionId");
  assert.equal(rendered.includes("sessionId"), false);
});

test("常驻团队直连发送：persistent↔campaign / persistent↔persistent 沿用 steerSession，null campaign 字段可落账", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-peer-team-send-"));
  try {
    const { engine, calls } = makeFakeEngine({
      campaigns: [
        camp("c-a", { supervisor: "project-owner-a", nodes: [lead("l1", { sessionId: "s-a1" })] }),
        camp("c-b", { supervisor: "project-owner-b", nodes: [lead("l1", { sessionId: "s-b1" })] }),
      ],
      teams: [
        team("alpha", { workspaceId: "ws-a", sessionId: "sess-team-alpha" }),
        team("beta", { workspaceId: "ws-a", sessionId: "sess-team-beta" }),
        team("far", { workspaceId: "ws-z", sessionId: "sess-team-far" }),
      ],
      dir,
    });
    const tools = toolkit(engine);
    const file = join(dir, JOURNAL);

    // persistent → campaign
    const p2c = await send(tools, "sess-team-alpha", {
      toLeadId: "c-b:l1", kind: "ask", text: "只读核对 b 并回执",
    });
    assert.equal(p2c.ok, true);
    assert.equal(p2c.delivered, true);
    assert.equal(calls.steer.at(-1).sessionId, "s-b1");
    let payload = calls.steer.at(-1).payload;
    assert.equal(payload.source.kind, "plugin-peer-send");
    assert.equal(payload.source.fromLeadId, "team:alpha");
    assert.equal(payload.source.fromSessionId, "sess-team-alpha");
    assert.equal(payload.source.fromCampaignId, null);
    assert.ok(payload.text.includes("fromLeadId: team:alpha"));
    assert.ok(payload.text.includes("fromCampaignId: null"));
    assert.ok(payload.text.includes("fromTeamId: alpha"));
    assert.ok(payload.text.includes("toLeadId: c-b:l1"));

    // campaign → persistent
    const c2p = await send(tools, "s-a1", {
      toLeadId: "team:beta", kind: "ask", text: "只读核对 beta 并回执",
    });
    assert.equal(c2p.ok, true);
    assert.equal(c2p.delivered, true);
    assert.equal(calls.steer.at(-1).sessionId, "sess-team-beta");
    payload = calls.steer.at(-1).payload;
    assert.equal(payload.source.kind, "plugin-peer-send");
    assert.equal(payload.source.fromLeadId, "c-a:l1");
    assert.equal(payload.source.fromCampaignId, "c-a");
    assert.ok(payload.text.includes("toLeadId: team:beta"));

    // persistent → persistent
    const p2p = await send(tools, "sess-team-beta", {
      toLeadId: "team:alpha", kind: "handoff", text: "只读证据交接",
    });
    assert.equal(p2p.ok, true);
    assert.equal(p2p.delivered, true);
    assert.equal(calls.steer.at(-1).sessionId, "sess-team-alpha");
    assert.equal(calls.steer.length, 3);
    assert.equal(calls.steer.every((c) => c.payload.id.startsWith("plugin-peer-send:peer-")), true);
    assert.equal(calls.steer.some((c) => c.sessionId.includes("projectOwner")), false, "CC/项目负责人从不被 steer");
    assert.deepEqual(calls.ensureWritable, [
      "cluster_peer_send", "cluster_peer_send", "cluster_peer_send",
    ]);

    const records = readCommJournal(file);
    assert.equal(records.length, 3);
    assert.deepEqual(records[0].from, {
      leadId: "team:alpha", sessionId: "sess-team-alpha", campaignId: null, nodeId: null, teamId: "alpha",
    });
    assert.deepEqual(records[0].to, {
      leadId: "c-b:l1", sessionId: "s-b1", campaignId: "c-b", nodeId: "l1",
    });
    assert.deepEqual(records[0].cc, ["project-owner-b"], "persistent 无 supervisor，只 cc campaign 一侧");
    assert.deepEqual(records[1].from, {
      leadId: "c-a:l1", sessionId: "s-a1", campaignId: "c-a", nodeId: "l1",
    });
    assert.deepEqual(records[1].to, {
      leadId: "team:beta", sessionId: "sess-team-beta", campaignId: null, nodeId: null, teamId: "beta",
    });
    assert.deepEqual(records[1].cc, ["project-owner-a"]);
    assert.deepEqual(records[2].from, {
      leadId: "team:beta", sessionId: "sess-team-beta", campaignId: null, nodeId: null, teamId: "beta",
    });
    assert.deepEqual(records[2].to, {
      leadId: "team:alpha", sessionId: "sess-team-alpha", campaignId: null, nodeId: null, teamId: "alpha",
    });
    assert.deepEqual(records[2].cc, [], "常驻团队之间不额外抄送项目负责人");

    // 落盘 from/to 只用约定字段：campaign 记录原四键；常驻团队记录多一个 teamId。
    for (const rec of records) {
      for (const party of [rec.from, rec.to]) {
        assert.equal(
          Object.keys(party).sort().join(","),
          party.teamId ? "campaignId,leadId,nodeId,sessionId,teamId" : "campaignId,leadId,nodeId,sessionId",
        );
      }
    }
    assert.ok(buildPeerMessage(records[2]).includes("fromTeamId: beta"));

    // 收件箱对外仍只给最小公开字段（无 sessionId/teamId 扩展），cc 过滤保持原语义。
    const inboxB = await tools.cluster_peer_inbox.execute({}, exec("project-owner-b"));
    assert.equal(inboxB.ok, true);
    assert.deepEqual(inboxB.entries.map((e) => e.seq), [1]);
    assert.deepEqual(inboxB.entries[0].from, { leadId: "team:alpha", campaignId: null, nodeId: null });
    assert.deepEqual(inboxB.entries[0].to, { leadId: "c-b:l1", campaignId: "c-b", nodeId: "l1" });
    assert.equal(JSON.stringify(inboxB).includes("sess-team"), false);
    assert.equal(JSON.stringify(inboxB).includes("sessionId"), false);
    assert.deepEqual((await tools.cluster_peer_inbox.execute({}, exec("project-owner-a"))).entries.map((e) => e.seq), [2]);
    const inboxTeamA = (await tools.cluster_peer_inbox.execute({}, exec("sess-team-alpha"))).entries;
    assert.deepEqual(inboxTeamA.map((e) => e.seq), [3], "团队 leader 会话在 inbox 可直查到发给 team:alpha 的 seq 3");
    assert.equal(inboxTeamA[0].via, "direct");

    // 常驻团队同样受同 workspace 限制；跨区拒绝不落账不投递。
    const steerBefore = calls.steer.length;
    const cross = await send(tools, "sess-team-alpha", { toLeadId: "team:far", kind: "notice", text: "cross" });
    assert.equal(cross.ok, false);
    assert.equal(cross.code, "peer_cross_workspace");
    assert.equal(cross.status, 403);
    const cross2 = await send(tools, "sess-team-far", { toLeadId: "team:alpha", kind: "notice", text: "cross" });
    assert.equal(cross2.code, "peer_cross_workspace");
    assert.equal(calls.steer.length, steerBefore);
    assert.equal(readCommJournal(file).length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("常驻团队 self 排除：目录不含自己，同 leadId 自发 403 且零落账零投递", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-peer-team-self-"));
  try {
    const { engine, calls } = makeFakeEngine({
      campaigns: [camp("c-a", { nodes: [lead("l1", { sessionId: "s-a" })] })],
      teams: [
        team("alpha", { sessionId: "sess-team-alpha" }),
        team("gamma", { sessionId: "sess-team-gamma" }),
      ],
      dir,
    });
    const tools = toolkit(engine);
    const view = await tools.cluster_peers.execute({}, exec("sess-team-alpha"));
    assert.equal(view.ok, true);
    assert.equal(view.self.leadId, "team:alpha");
    assert.deepEqual(view.peers.map((p) => p.leadId).sort(), ["c-a:l1", "team:gamma"]);
    assert.equal(view.peers.some((p) => p.leadId === "team:alpha"), false, "peers 不含自己");
    assert.equal(view.peers.some((p) => p.leadId === "c-a:l1" && p.sessionId === "s-a"), false, "不泄露自己或他人 session");

    const self = await send(tools, "sess-team-alpha", {
      toLeadId: "team:alpha", kind: "ask", text: "self",
    });
    assert.equal(self.ok, false);
    assert.equal(self.code, "peer_self_send");
    assert.equal(self.status, 403);
    assert.equal(calls.steer.length, 0);
    assert.equal(existsSync(join(dir, JOURNAL)), false, "拒绝不创建 journal");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("畸形/不活跃/冲突的常驻团队记录 fail-closed 跳过；campaign lead 目录不受影响", async () => {
  const rows = [
    null,
    "not-a-record",
    [],
    team("good", { sessionId: "sess-good", title: "Good Team", teamSize: 5 }),
    team("good", { sessionId: "sess-good-duplicate" }), // leadId 重复：保留先出现的
    team("bad-status", { status: "closed" }),
    team("bad-role", { role: "member" }),
    team("bad-leadid", { leadId: "team:someone-else" }),
    team("bad-campaign", { campaignId: "c-a" }),
    team("bad-node", { nodeId: "l1" }),
    team("bad-supervisor", { supervisorSessionId: "project-owner-a" }),
    team("bad-size-zero", { teamSize: 0 }),
    team("bad-size-string", { teamSize: "2" }),
    team("bad-workspace", { workspaceId: "  " }),
    team("bad-title", { title: "" }),
    team("bad-session", { sessionId: "   " }),
    team("bad-teamid", { teamId: "has space", leadId: "team:has space" }),
    { ...team("missing-role"), role: undefined },
    // 与 campaign lead c-a:l1 的 sessionId 冲突：整条常驻记录忽略，身份归 campaign lead。
    team("collides-campaign", { workspaceId: "ws-a", sessionId: "s-a1", title: "Collides" }),
    // 常驻团队之间 sessionId 冲突：第二条忽略。
    team("same-session-b", { workspaceId: "ws-a", sessionId: "sess-good", title: "Same session B" }),
    // 与 campaign leadId "team:x" 冲突：常驻 team:x 忽略。
    team("x", { workspaceId: "ws-a", sessionId: "sess-team-x" }),
  ];
  const { engine, calls } = makeFakeEngine({
    campaigns: [
      camp("c-a", { nodes: [lead("l1", { sessionId: "s-a1" })] }),
      camp("team", { nodes: [lead("x", { sessionId: "s-campaign-x" })] }),
    ],
    teams: rows,
  });
  const internal = resolveActiveLeads(engine);
  const ids = internal.map((row) => row.leadId);
  assert.deepEqual(ids.sort(), ["c-a:l1", "team:good", "team:x"]);
  assert.equal(internal.find((row) => row.leadId === "team:good").sessionId, "sess-good");
  assert.equal(internal.find((row) => row.leadId === "team:good").teamSize, 5);
  // 冲突行没有把 campaign lead 挤掉或改掉。
  assert.equal(internal.find((row) => row.leadId === "c-a:l1").sessionId, "s-a1");
  assert.equal(internal.find((row) => row.leadId === "team:x").campaignId, "team");
  assert.equal(internal.find((row) => row.leadId === "team:x").nodeId, "x");
  assert.equal(ids.some((id) => id === "team:collides-campaign"), false);
  assert.equal(ids.some((id) => id === "team:same-session-b"), false);

  const tools = toolkit(engine);
  const goodView = await tools.cluster_peers.execute({}, exec("sess-good"));
  assert.equal(goodView.ok, true);
  assert.equal(goodView.self.leadId, "team:good");
  assert.deepEqual(goodView.peers.map((p) => p.leadId).sort(), ["c-a:l1", "team:x"]);
  // 被跳过的行对应会话不是 lead：重复/冲突 session 或 leadId 均不能冒用身份。
  for (const sid of ["sess-good-duplicate", "sess-team-x", "sess-team-bad-status", "sess-team-missing-role"]) {
    const denied = await tools.cluster_peers.execute({}, exec(sid));
    assert.equal(denied.ok, false, `${sid} 不应成为 caller`);
    assert.equal(denied.code, "peer_not_lead");
    assert.equal(denied.status, 403);
  }
  // 与 campaign 冲突的 session 仍归 campaign lead（未被常驻行抢走，也不 ambiguous）。
  const campaignView = await tools.cluster_peers.execute({}, exec("s-a1"));
  assert.equal(campaignView.ok, true);
  assert.equal(campaignView.self.leadId, "c-a:l1");
  assert.equal(campaignView.peers.some((p) => p.leadId === "team:collides-campaign"), false);

  // engine 方法抛错/返回非数组：忽略常驻来源，campaign 目录仍可用（fail-closed 不炸）。
  for (const listTeams of [
    () => { throw new Error("team registry boom"); },
    () => null,
    () => ({ not: "an array" }),
  ]) {
    const { engine: broken } = makeFakeEngine({
      campaigns: [camp("c-a", { nodes: [lead("l1", { sessionId: "s-a1" })] })],
      listTeams,
    });
    assert.deepEqual(resolveActiveLeads(broken).map((row) => row.leadId), ["c-a:l1"]);
    const view = await toolkit(broken).cluster_peers.execute({}, exec("s-a1"));
    assert.equal(view.ok, true);
    assert.deepEqual(view.peers, []);
    assert.equal(calls.steer.length, 0);
  }
});

test("peer 工具可见描述：lead 可为 campaign lead 或常驻团队 leader，同区 active peer 可直接协调，且无版本/日期噪声", () => {
  const tools = toolkit({});
  for (const name of ["cluster_peers", "cluster_peer_send"]) {
    const text = tools[name].description;
    assert.match(text, /工作id:nodeId/);
    assert.match(text, /team:<teamId>/);
    assert.match(text, /同工作区 active peer/);
    assert.match(text, /常驻团队/);
  }
  const toLeadId = tools.cluster_peer_send.parameters.properties.toLeadId.description;
  assert.match(toLeadId, /工作id:nodeId/);
  assert.match(toLeadId, /team:<teamId>/);
  assert.match(tools.cluster_peer_send.description, /同工作区 active peer 之间可直接协调/);
  for (const tool of Object.values(tools)) {
    assert.equal(new RegExp("\\b\\u0043\\u0045\\u004f\\b|\\u9996\\u5e2d\\u6267\\u884c\\u5b98|\\u6267\\u884c\\u957f").test(tool.description), false, `${tool.name} 不得回退旧称谓`);
    assert.equal(/\bW\d+\b|20\d{2}-\d{2}-\d{2}|\bv\d+\b/.test(tool.description), false, `${tool.name} 描述带噪声`);
    assert.equal(/\bW\d+\b|20\d{2}-\d{2}-\d{2}|\bv\d+\b/.test(JSON.stringify(tool.parameters ?? {})), false);
  }
});
