/**
 * w81-peer-comm.test.js — W81-B 受管 lead 点对点通讯聚焦回归。
 * 覆盖：实时目录（同 workspace active lead）、retry 换 session、越权/伪造参数拒绝、
 * source/envelope 防冒充、独立 journal 0600/CC 去重/幂等/限流/有界压缩、
 * steer 失败如实 failed、项目负责人只读 pull 收件箱、W80 停机 gate、真实 ClusterEngine 不改 campaign/ledger。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  PEER_JOURNAL_FILENAME, PEER_JOURNAL_MAX_RECORDS, PEER_RATE_LIMIT, PEER_TEXT_MAX,
  buildPeerMessage, compactCommJournal, createPeerTools, readCommJournal, resolveActiveLeads,
  scanPeerPayload,
} from "../lib/peer-comm.js";
import {
  LEAD_ALLOWED_TOOLS, NODE_DENIED_TOOL_GROUPS, NODE_DENIED_TOOLS, nodeSurfaceDenyFor,
} from "../lib/node-surface.js";
import { withClusterStanddownGate } from "../lib/tools.js";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { GUARDED_ENGINE_METHODS, withReadinessGuard } from "../lib/index.js";
import { MODEL_CATALOG, makeRunner, withTempDir } from "./fake-runner.mjs";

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

/** 最小 fake engine：get 返回副本（模拟 permissionView），每次读都是当前事实；可注入投递行为。 */
function makeFakeEngine(campaigns, { dir = null, steer = null } = {}) {
  const map = new Map(campaigns.map((c) => [c.id, c]));
  const calls = {
    steer: [], report: 0, transportReport: 0, persist: 0, saveCampaign: 0, ensureWritable: [],
  };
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
      if (steer) return steer(sessionId, payload, calls.steer.length);
      return { delivered: true, via: "steer" };
    },
    report() { calls.report += 1; return { ok: true }; },
    transportReport() { calls.transportReport += 1; return { ok: true }; },
    persist() { calls.persist += 1; },
    saveCampaign() { calls.saveCampaign += 1; },
  };
  return { engine, map, calls };
}

function toolkit(engine, opts = {}) {
  return Object.fromEntries(createPeerTools({ engine, ...opts }).map((tool) => [tool.name, tool]));
}

test("W81-B 工具 description 只写当前可执行信息：不带工单号/日期/可见版本前缀", () => {
  const definitions = createPeerTools({ engine: {} });
  assert.deepEqual(definitions.map((tool) => tool.name), ["cluster_peers", "cluster_peer_send", "cluster_peer_inbox"]);
  for (const tool of definitions) {
    assert.equal(/\bW\d+\b|20\d{2}-\d{2}-\d{2}|\bv\d+\b/.test(tool.description), false, `${tool.name} description 带噪声`);
    assert.equal(/\bW\d+\b|20\d{2}-\d{2}-\d{2}|\bv\d+\b/.test(JSON.stringify(tool.parameters ?? {})), false, `${tool.name} 参数 description 带噪声`);
  }
});

const exec = (sessionId) => ({ agent: { sessionId } });
function send(tools, sessionId, args) {
  return tools.cluster_peer_send.execute(args, exec(sessionId));
}

function seedRecord({ id, seq, cc = [], fromSession = "s-seed", at = "2026-12-19T10:00:00.000Z", text = "seed", kind = "notice" }) {
  return {
    id, seq, at, workspaceId: "ws-a", kind, text, taskRef: null, needsReply: false, replyBy: null,
    from: { leadId: "c-seed:l1", sessionId: fromSession, campaignId: "c-seed", nodeId: "l1" },
    to: { leadId: "c-seed:l2", sessionId: "s-seed2", campaignId: "c-seed", nodeId: "l2" },
    cc, deliveryState: "delivered", error: null,
  };
}

test("W81-B 目录：仅同工作区 active lead；普通节点/非 lead/终态/跨区/伪造参数均不可用", async () => {
  const { engine } = makeFakeEngine([
    camp("c-a", {
      supervisor: "project-owner-a",
      nodes: [
        lead("l1", { sessionId: "s-a1", title: "Alpha lead", teamSize: 3 }),
        lead("l2", { sessionId: "s-a2", title: "Alpha backup" }),
        { id: "u1", title: "unit", kind: "unit", status: "running", sessionId: "s-unit" },
        { id: "m1", title: "member", kind: "unit", teamRole: "member", status: "running", sessionId: "s-member" },
        lead("l-done", { sessionId: "s-done", status: "completed" }),
        lead("l-empty", { sessionId: "" }),
      ],
    }),
    camp("c-b", { supervisor: "project-owner-b", nodes: [lead("l1", { sessionId: "s-b1", title: "Beta lead" })] }),
    camp("c-b2", { supervisor: "project-owner-b2", nodes: [lead("l1", { sessionId: "s-b2" })] }),
    camp("c-ws-z", { workspaceId: "ws-z", supervisor: "project-owner-z", nodes: [lead("l1", { sessionId: "s-z1" })] }),
    camp("c-paused", { status: "paused", supervisor: "project-owner-p", nodes: [lead("l1", { sessionId: "s-p" })] }),
    camp("c-completed", { status: "completed", supervisor: "project-owner-comp", nodes: [lead("l1", { sessionId: "s-comp" })] }),
    camp("c-archived", { supervisor: "project-owner-arch", archived: true, nodes: [lead("l1", { sessionId: "s-arch" })] }),
    camp("c-listening", { status: "listening", supervisor: "project-owner-listen", nodes: [lead("l1", { sessionId: "s-listen" })] }),
    camp("c-nows", { workspaceId: "", supervisor: "project-owner-nows", nodes: [lead("l1", { sessionId: "s-nows" })] }),
  ]);
  const tools = toolkit(engine);

  const res = await tools.cluster_peers.execute({}, exec("s-a1"));
  assert.equal(res.ok, true);
  assert.equal(res.workspaceId, "ws-a");
  assert.equal(res.self.leadId, "c-a:l1");
  assert.equal(res.count, 4);
  assert.deepEqual(
    res.peers.map((p) => p.leadId).sort(),
    ["c-a:l2", "c-b2:l1", "c-b:l1", "c-listening:l1"],
  );
  assert.ok(res.peers.every((p) => p.role === "lead" && p.status === "running"));
  // 最小字段：不暴露 sessionId / supervisor / 任意会话。
  const serialized = JSON.stringify(res);
  assert.equal(serialized.includes("sessionId"), false);
  assert.equal(serialized.includes("sess-"), false);
  assert.equal(serialized.includes("project-owner-a"), false);
  assert.deepEqual(
    Object.keys(res.peers.find((p) => p.leadId === "c-a:l2")).sort(),
    ["campaignId", "leadId", "nodeId", "role", "status", "teamSize", "title"],
  );
  const internal = resolveActiveLeads(engine).find((l) => l.leadId === "c-a:l2");
  assert.equal(internal.sessionId, "s-a2");
  assert.equal(internal.workspaceId, "ws-a");
  // 同 workspace 不同 campaign 的 active lead 均可见（c-b、c-b2、c-listening），跨区/终态/缺 workspace 不可见。
  assert.equal(res.peers.some((p) => p.leadId.startsWith("c-ws-z")), false);
  assert.equal(res.peers.some((p) => p.leadId.startsWith("c-archived")), false);
  assert.equal(res.peers.some((p) => p.leadId === "c-a:l1"), false, "排除自己");

  for (const sid of ["s-unit", "s-member", "s-done", "s-p", "s-comp", "s-arch", "s-nows", "s-a2x", "project-owner-a"]) {
    const r = await tools.cluster_peers.execute({}, exec(sid));
    assert.equal(r.ok, false, `${sid} 不应可读目录`);
    assert.equal(r.code, "peer_not_lead");
    assert.equal(r.status, 403);
  }
  for (const badExec of [{}, { agent: {} }, null, undefined]) {
    const r = await tools.cluster_peers.execute({}, badExec);
    assert.equal(r.code, "peer_no_caller");
    assert.equal(r.status, 401);
  }
  // 参数伪造 sessionId/workspaceId 无效：目录工具不接受任何参数。
  for (const forged of [{ sessionId: "s-a2" }, { workspaceId: "ws-z" }, { fromLeadId: "c-a:l2" }]) {
    const r = await tools.cluster_peers.execute(forged, exec("s-a1"));
    assert.equal(r.ok, false);
    assert.equal(r.code, "peer_invalid_args");
    assert.equal(r.status, 400);
  }
  // 身份只取 exec.agent.sessionId（含 agent.id 旧形态回退）。
  const viaId = await tools.cluster_peers.execute({}, { agent: { id: "s-a1" } });
  assert.equal(viaId.ok, true);
  assert.equal(viaId.self.leadId, "c-a:l1");
});

test("W81-B 目录不缓存：retry 换 sessionId 后自动换目标，旧 session 即失权；node 终态不可达", async () => {
  const { dir, cleanup } = withTempDir("ac-w81-retry-");
  try {
    const { engine, map, calls } = makeFakeEngine([
      camp("c-a", { supervisor: "project-owner-a", nodes: [lead("l1", { sessionId: "s-a" })] }),
      camp("c-b", { supervisor: "project-owner-b", nodes: [lead("l1", { sessionId: "s-b-old" })] }),
    ], { dir });
    const tools = toolkit(engine);
    let res = await send(tools, "s-a", { toLeadId: "c-b:l1", kind: "ask", text: "first" });
    assert.equal(res.ok, true);
    assert.equal(calls.steer.at(-1).sessionId, "s-b-old");
    assert.equal((await tools.cluster_peers.execute({}, exec("s-b-old"))).ok, true);

    // W81 retry：同一 leadId 的当前 session 更新，无缓存。
    map.get("c-b").nodes[0].sessionId = "s-b-new";
    const stale = await tools.cluster_peers.execute({}, exec("s-b-old"));
    assert.equal(stale.ok, false);
    assert.equal(stale.code, "peer_not_lead");
    const fresh = await tools.cluster_peers.execute({}, exec("s-b-new"));
    assert.equal(fresh.ok, true);
    assert.equal(fresh.self.leadId, "c-b:l1");
    assert.deepEqual(fresh.peers.map((p) => p.leadId), ["c-a:l1"]);
    res = await send(tools, "s-a", { toLeadId: "c-b:l1", kind: "notice", text: "second" });
    assert.equal(res.ok, true);
    assert.equal(calls.steer.at(-1).sessionId, "s-b-new");
    assert.equal(calls.steer.length, 2);
    // 旧 session 不能再发（失权即时生效）。
    const staleSend = await send(tools, "s-b-old", { toLeadId: "c-a:l1", kind: "notice", text: "stale" });
    assert.equal(staleSend.ok, false);
    assert.equal(staleSend.code, "peer_not_lead");
    assert.equal(calls.steer.length, 2);

    map.get("c-b").nodes[0].status = "completed";
    res = await send(tools, "s-a", { toLeadId: "c-b:l1", kind: "notice", text: "third" });
    assert.equal(res.ok, false);
    assert.equal(res.code, "peer_target_unavailable");
    assert.equal(res.status, 404);
    assert.equal(calls.steer.length, 2);
    const afterDone = await tools.cluster_peers.execute({}, exec("s-a"));
    assert.deepEqual(afterDone.peers, []);
  } finally {
    cleanup();
  }
});

test("W81-B 发送：source=plugin-peer-send、agent 边界、无项目负责人唤醒；独立 journal/0600/CC 去重/幂等", async () => {
  const { dir, cleanup } = withTempDir("ac-w81-send-");
  try {
    const { engine, calls } = makeFakeEngine([
      camp("c-a", { supervisor: "sess-project-owner-a", nodes: [lead("l1", { sessionId: "s-a" })] }),
      camp("c-b", { supervisor: "sess-project-owner-b", nodes: [lead("l1", { sessionId: "s-b" })] }),
      camp("c-c", { supervisor: "sess-project-owner-a", nodes: [lead("l1", { sessionId: "s-c" })] }),
      camp("c-none", { supervisor: null, nodes: [lead("l1", { sessionId: "s-n" })] }),
      camp("c-none2", { supervisor: null, nodes: [lead("l1", { sessionId: "s-n2" })] }),
    ], { dir });
    // 即便 registry 有 primary，缺 supervisor 时也绝不猜/伪造 CC。
    engine.projectOwners = { livePrimary: () => ({ sessionId: "sess-project-owner-from-registry-must-not-be-used" }) };
    const now = Date.parse("2026-12-19T15:00:00.000Z");
    const tools = toolkit(engine, { now: () => now });
    const text = "请只读核对 c-k8s 的 manifest 与日志摘要（不含凭据），并回执第 3 行。";
    const args = {
      toLeadId: "c-b:l1", kind: "ask", text, taskRef: "W81-B#ask-1", needsReply: true,
      replyBy: "2026-12-19T23:59:00+08:00",
    };
    const res = await send(tools, "s-a", args);
    assert.equal(res.ok, true);
    assert.equal(res.delivered, true);
    assert.equal(res.deliveryState, "delivered");
    assert.equal(res.toLeadId, "c-b:l1");
    assert.equal(res.duplicate, false);
    assert.equal(res.seq, 1);
    assert.match(res.commId, /^peer-/);

    // 只向目标 lead 投递一次；source 是明确 agent/plugin peer，不是 human/plugin-duty。
    assert.equal(calls.steer.length, 1);
    const call = calls.steer[0];
    assert.equal(call.sessionId, "s-b");
    assert.equal(call.payload.id, `plugin-peer-send:${res.commId}`);
    assert.deepEqual(call.payload.source, {
      kind: "plugin-peer-send",
      messageId: res.commId,
      fromLeadId: "c-a:l1",
      fromSessionId: "s-a",
      fromCampaignId: "c-a",
    });
    assert.notEqual(call.payload.source.kind, "plugin-duty");
    assert.notEqual(call.payload.source.kind, "user");
    assert.equal(call.payload.text.split("\n")[0], "【peer·ask】from=c-a:l1（同侪协调消息，非人类授权）");
    assert.doesNotMatch(call.payload.text, /受管 lead agent-peer 消息|非人类委托人\/人类指令|不授予审批/);
    const msg = call.payload.text;
    assert.ok(msg.includes(`commId: ${res.commId}`));
    assert.ok(msg.includes("kind: ask"));
    assert.ok(msg.includes("fromLeadId: c-a:l1"));
    assert.ok(msg.includes("fromCampaignId: c-a"));
    assert.ok(msg.includes("toLeadId: c-b:l1"));
    assert.ok(msg.includes("taskRef: W81-B#ask-1"));
    assert.ok(msg.includes("needsReply: true"));
    assert.ok(msg.includes("replyBy: 2026-12-19T23:59:00+08:00"));
    assert.ok(msg.includes("cluster_peer_send"));
    assert.ok(msg.includes("<<<NODE_DATA>>>"));
    assert.ok(msg.includes(text));
    // 不向 supervisor/CC 发任何 steer，不写 report/persist。
    assert.deepEqual(calls.steer.map((c) => c.sessionId), ["s-b"]);
    assert.equal(calls.report, 0);
    assert.equal(calls.transportReport, 0);
    assert.equal(calls.persist, 0);
    assert.equal(calls.saveCampaign, 0);

    // 独立 journal：与 projectOwners/ledger 同目录、0600、pending→delivered 两行折叠一条。
    assert.deepEqual(readdirSync(dir), [JOURNAL]);
    const file = join(dir, JOURNAL);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const rawLines = readFileSync(file, "utf8").trim().split("\n");
    assert.equal(rawLines.length, 2);
    assert.equal(JSON.parse(rawLines[0]).deliveryState, "pending");
    assert.equal(JSON.parse(rawLines[1]).deliveryState, "delivered");
    const recs = readCommJournal(file);
    assert.equal(recs.length, 1);
    const rec = recs[0];
    assert.equal(rec.id, res.commId);
    assert.equal(rec.seq, 1);
    assert.equal(rec.at, new Date(now).toISOString());
    assert.equal(rec.workspaceId, "ws-a");
    assert.equal(rec.kind, "ask");
    assert.equal(rec.text, text);
    assert.equal(rec.taskRef, "W81-B#ask-1");
    assert.equal(rec.needsReply, true);
    assert.equal(rec.replyBy, "2026-12-19T23:59:00+08:00");
    assert.deepEqual(rec.from, { leadId: "c-a:l1", sessionId: "s-a", campaignId: "c-a", nodeId: "l1" });
    assert.deepEqual(rec.to, { leadId: "c-b:l1", sessionId: "s-b", campaignId: "c-b", nodeId: "l1" });
    assert.deepEqual(rec.cc, ["sess-project-owner-a", "sess-project-owner-b"]);
    assert.equal(rec.deliveryState, "delivered");
    assert.equal(rec.error, null);
    assert.equal("idempotencyKey" in rec, false);

    // 同一 supervisor 去重。
    const r2 = await send(tools, "s-a", {
      toLeadId: "c-c:l1", kind: "notice", text: "same supervisor", idempotencyKey: "idem-same",
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.seq, 2);
    assert.deepEqual(readCommJournal(file)[1].cc, ["sess-project-owner-a"]);

    // 幂等键：同发送者重复调用返回原结果，不重复投递、不新增 journal。
    const steerCount = calls.steer.length;
    const r3 = await send(tools, "s-a", {
      toLeadId: "c-c:l1", kind: "notice", text: "same supervisor", idempotencyKey: "idem-same",
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.duplicate, true);
    assert.equal(r3.commId, r2.commId);
    assert.equal(r3.seq, r2.seq);
    assert.equal(calls.steer.length, steerCount);
    assert.equal(readCommJournal(file).length, 2);

    // 单侧/双侧缺 supervisor：只取现有 supervisor.sessionId，不猜 registry primary。
    const r4 = await send(tools, "s-a", {
      toLeadId: "c-none:l1", kind: "handoff", text: "no supervisor target",
    });
    assert.equal(r4.ok, true);
    assert.equal(r4.seq, 3);
    assert.deepEqual(readCommJournal(file)[2].cc, ["sess-project-owner-a"]);
    const r5 = await send(tools, "s-n", {
      toLeadId: "c-none2:l1", kind: "receipt", text: "both missing supervisors",
    });
    assert.equal(r5.ok, true);
    assert.equal(r5.seq, 4);
    assert.deepEqual(readCommJournal(file)[3].cc, []);
    // CC / registry primary 从不被 steer。
    assert.ok(calls.steer.every((c) => ["s-b", "s-c", "s-n", "s-n2"].includes(c.sessionId)));
    assert.equal(calls.steer.some((c) => c.sessionId.includes("projectOwner")), false);
    assert.equal(calls.steer.some((c) => c.sessionId.includes("registry")), false);
    assert.equal(calls.report + calls.transportReport + calls.persist + calls.saveCampaign, 0);

    // buildPeerMessage 纯函数输出可独立验证（无 user/审批授权字样被误当授权）。
    const message = buildPeerMessage(rec);
    assert.equal(message.split("\n")[0], "【peer·ask】from=c-a:l1（同侪协调消息，非人类授权）");
    assert.doesNotMatch(message, /受管 lead agent-peer 消息|非人类委托人|不是 user 授权/);
  } finally {
    cleanup();
  }
});

test("W81-B 发送拒绝：非 lead/自己/跨区/终态/未知名/参数伪造/超长/危险载荷；拒绝不落账不投递", async () => {
  const { dir, cleanup } = withTempDir("ac-w81-deny-");
  try {
    const { engine, calls } = makeFakeEngine([
      camp("c-a", {
        supervisor: "sess-project-owner-a",
        nodes: [
          lead("l1", { sessionId: "s-a" }),
          lead("l2", { sessionId: "s-a2" }),
          { id: "u1", kind: "unit", title: "Unit", status: "running", sessionId: "s-unit" },
        ],
      }),
      camp("c-b", { supervisor: "sess-project-owner-b", nodes: [lead("l1", { sessionId: "s-b" })] }),
      camp("c-ws-z", { workspaceId: "ws-z", supervisor: "sess-project-owner-z", nodes: [lead("l1", { sessionId: "s-z" })] }),
      camp("c-done", { supervisor: "sess-project-owner-done", nodes: [lead("l1", { sessionId: "s-done", status: "completed" })] }),
      camp("c-paused", { status: "paused", supervisor: "sess-project-owner-p", nodes: [lead("l1", { sessionId: "s-p" })] }),
      camp("c-nosession", { supervisor: "sess-project-owner-ns", nodes: [lead("l1", { sessionId: "" })] }),
    ], { dir });
    const tools = toolkit(engine);
    const file = join(dir, JOURNAL);
    const base = { toLeadId: "c-b:l1", kind: "ask", text: "hello" };
    const expect = async (args, sid, code, status) => {
      const r = await send(tools, sid, args);
      assert.equal(r.ok, false, `应拒绝: ${JSON.stringify(args)}`);
      assert.equal(r.code, code, `code for ${JSON.stringify(args)}`);
      assert.equal(r.status, status);
      return r;
    };
    // 身份：普通节点 / 终态 lead / 暂停 campaign lead 均非 active lead；缺 caller。
    await expect(base, "s-unit", "peer_not_lead", 403);
    await expect(base, "s-done", "peer_not_lead", 403);
    await expect(base, "s-p", "peer_not_lead", 403);
    await expect(base, "s-b", "peer_self_send", 403); // 对自己 c-b:l1
    for (const badExec of [{}, { agent: {} }, null, undefined]) {
      const noCaller = await tools.cluster_peer_send.execute(base, badExec);
      assert.equal(noCaller.ok, false);
      assert.equal(noCaller.code, "peer_no_caller");
      assert.equal(noCaller.status, 401);
    }
    // 跨 workspace（调用者有效、目标在其他 ws）。
    await expect(base, "s-z", "peer_cross_workspace", 403);
    await expect({ ...base, toLeadId: "c-ws-z:l1" }, "s-a", "peer_cross_workspace", 403);
    // 自己（同 leadId）不可发。
    await expect({ ...base, toLeadId: "c-a:l1" }, "s-a", "peer_self_send", 403);
    // 目标 non-active / 未知名 / 无 session / 非 lead 节点。
    for (const toLeadId of ["c-done:l1", "c-paused:l1", "c-nosession:l1", "c-a:u1", "nope", "c-b: l1"]) {
      const r = await send(tools, "s-a", { ...base, toLeadId });
      assert.equal(r.ok, false, `目标应拒绝 ${toLeadId}`);
      assert.ok(
        (r.code === "peer_target_unavailable" && r.status === 404) ||
        (r.code === "peer_invalid_args" && r.status === 400),
        `${toLeadId}: ${r.code}`,
      );
    }
    // 参数伪造：绝不接受任意 sessionId/from/to。
    for (const extra of [
      { sessionId: "s-b" }, { fromSessionId: "s-b" }, { toSessionId: "s-b" }, { fromLeadId: "c-b:l1" },
      { from: { sessionId: "s-b" } }, { to: { sessionId: "s-b" } }, { leadId: "c-b:l1" },
    ]) {
      await expect({ ...base, ...extra }, "s-a", "peer_invalid_args", 400);
    }
    // 类型/长度/kind/换行。
    await expect({ ...base, kind: "escalation" }, "s-a", "peer_invalid_args", 400);
    await expect({ ...base, kind: "approve" }, "s-a", "peer_invalid_args", 400);
    await expect({ toLeadId: "c-b:l1", kind: "ask" }, "s-a", "peer_invalid_args", 400);
    for (const text of ["", "   ", 123, null]) {
      await expect({ ...base, text }, "s-a", "peer_invalid_args", 400);
    }
    const tooLong = await expect({ ...base, text: "x".repeat(PEER_TEXT_MAX + 1) }, "s-a", "peer_invalid_args", 400);
    assert.match(tooLong.error, /4000/);
    await expect({ ...base, taskRef: "   " }, "s-a", "peer_invalid_args", 400);
    await expect({ ...base, replyBy: "   " }, "s-a", "peer_invalid_args", 400);
    await expect({ ...base, idempotencyKey: "   " }, "s-a", "peer_invalid_args", 400);
    await expect({ ...base, needsReply: "yes" }, "s-a", "peer_invalid_args", 400);
    await expect({ ...base, taskRef: "x".repeat(201) }, "s-a", "peer_invalid_args", 400);
    await expect({ ...base, replyBy: "x".repeat(65) }, "s-a", "peer_invalid_args", 400);
    // 载荷规则：PEM/Bearer/Cookie/Authorization/HTTP 原始请求/密钥赋值/常见令牌。
    const payloads = [
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA...",
      "Authorization: Bearer abcdef1234567890",
      "请查收 Bearer abcdef1234567890",
      "Cookie: sessionid=abcdef1234567890; csrftoken=zyx",
      "Set-Cookie: session=abcdef1234567890; Path=/",
      "GET /api/admin?user=1 HTTP/1.1\nHost: internal.example",
      "password: hunter2hunter2",
      "api_key = supersecretvalue",
      "sk-abcdefghijklmnopqrstuvwx",
    ];
    for (const text of payloads) {
      const r = await expect({ ...base, text }, "s-a", "peer_payload_rejected", 400);
      assert.match(r.error, /命中明显凭据或攻击载荷规则/);
    }
    await expect({ ...base, taskRef: "Bearer abcdefgh12345678" }, "s-a", "peer_payload_rejected", 400);
    // idempotencyKey 同样过载荷扫描（会被拒绝），合法键在 journal 只落 sha256 哈希不落原文。
    await expect({ ...base, idempotencyKey: "Bearer abcdefgh12345678" }, "s-a", "peer_payload_rejected", 400);
    await expect({ ...base, idempotencyKey: "-----BEGIN PRIVATE KEY-----" }, "s-a", "peer_payload_rejected", 400);
    // 规则是有限基线：普通协调文本（包含 "cookie" 这个词但无 header）不误杀。
    assert.equal(scanPeerPayload("请不要在 peer 消息里附带 cookie 或密钥；只读核对规格即可。"), null);
    assert.equal(scanPeerPayload("-----BEGIN PRIVATE KEY-----\nabc"), "pem_private_key");
    assert.equal(scanPeerPayload("Bearer abcdefgh12345678"), "bearer_token");
    assert.equal(scanPeerPayload("Cookie: sid=abcdefgh"), "cookie_header");
    assert.equal(scanPeerPayload("GET /x HTTP/1.1\nHost: y"), "http_raw_request");
    assert.equal(scanPeerPayload("普通协作文本"), null);

    // 以上全部拒绝均不得投递、不得写 journal（文件尚未创建）。
    assert.equal(calls.steer.length, 0);
    assert.equal(existsSync(file), false);
    assert.equal(calls.report + calls.transportReport + calls.persist + calls.saveCampaign, 0);

    // 未带任何伪造字段的合法发送仍然成功（证明拒绝不是一刀切）。
    const okRes = await send(tools, "s-a", base);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.seq, 1);
    assert.equal(calls.steer.length, 1);
    assert.equal(calls.steer[0].sessionId, "s-b");
    assert.equal(readCommJournal(file).length, 1);

    // 单行字段中的换行/制表符被清洗为空格（防 header 注入），不会多出一行/伪造头部。
    const sanitized = await send(tools, "s-a", {
      ...base, taskRef: "line1\nline2", replyBy: "soon\tsoon", idempotencyKey: "idem\nx",
    });
    assert.equal(sanitized.ok, true);
    assert.equal(sanitized.seq, 2);
    const recSanitized = readCommJournal(file)[1];
    assert.equal(recSanitized.taskRef, "line1 line2");
    assert.equal(recSanitized.replyBy, "soon soon");
    assert.equal(recSanitized.idempotencyKey, undefined);
    assert.equal("idempotencyKey" in recSanitized, false);
    assert.equal(recSanitized.idempotencyKeyHash, createHash("sha256").update("idem x", "utf8").digest("hex"));
    assert.equal(readFileSync(file, "utf8").includes("idem x"), false);
    const headerText = calls.steer[1].payload.text;
    assert.ok(headerText.includes("taskRef: line1 line2"));
    assert.ok(headerText.includes("replyBy: soon soon"));
    assert.equal(headerText.split("\n").filter((line) => line.startsWith("taskRef:")).length, 1);
    assert.equal(calls.steer[1].sessionId, "s-b");
    assert.equal(readCommJournal(file).length, 2);

    // journal 目录不可解析时 fail-closed（不投递）。
    const { engine: noDirEngine, calls: noDirCalls } = makeFakeEngine([
      camp("c-a", { nodes: [lead("l1", { sessionId: "s-a" })] }),
      camp("c-b", { nodes: [lead("l1", { sessionId: "s-b" })] }),
    ]);
    const noDirTools = toolkit(noDirEngine);
    const noDir = await send(noDirTools, "s-a", base);
    assert.equal(noDir.ok, false);
    assert.equal(noDir.code, "peer_journal_unavailable");
    assert.equal(noDir.status, 503);
    assert.equal(noDirCalls.steer.length, 0);
    // stateDir 参注入可替代 engine.store.dir（真实宿主 engine.stateDir 同义）。
    const fallbackDir = join(dir, "fallback-instance");
    const fallbackTools = toolkit(noDirEngine, { stateDir: fallbackDir });
    const fallbackRes = await send(fallbackTools, "s-a", base);
    assert.equal(fallbackRes.ok, true);
    assert.equal(existsSync(join(fallbackDir, JOURNAL)), true);
  } finally {
    cleanup();
  }
});

test("W81-B steer 失败如实 failed/工具失败；失败不漏记 CC；收件箱可过滤；W80 停机 gate 仍生效", async () => {
  const { dir, cleanup } = withTempDir("ac-w81-fail-");
  try {
    let mode = "no_agent";
    const { engine, calls } = makeFakeEngine([
      camp("c-a", { supervisor: "sess-project-owner-a", nodes: [lead("l1", { sessionId: "s-a" })] }),
      camp("c-b", { supervisor: "sess-project-owner-b", nodes: [lead("l1", { sessionId: "s-b" })] }),
    ], {
      dir,
      steer: async () => {
        if (mode === "no_agent") return { delivered: false, reason: "no_agent" };
        if (mode === "throw") throw new Error("boom-steer");
        return { delivered: true, via: "steer" };
      },
    });
    const tools = toolkit(engine);
    const file = join(dir, JOURNAL);
    const r1 = await send(tools, "s-a", { toLeadId: "c-b:l1", kind: "ask", text: "fail one" });
    assert.equal(r1.ok, false);
    assert.equal(r1.delivered, false);
    assert.equal(r1.code, "peer_delivery_failed");
    assert.equal(r1.status, 502);
    assert.equal(r1.deliveryState, "failed");
    assert.equal(r1.seq, 1);
    assert.match(r1.error, /no_agent/);
    let recs = readCommJournal(file);
    assert.equal(recs.length, 1);
    assert.equal(recs[0].deliveryState, "failed");
    assert.match(recs[0].error, /no_agent/);
    assert.deepEqual(recs[0].cc, ["sess-project-owner-a", "sess-project-owner-b"]);

    mode = "throw";
    const r2 = await send(tools, "s-a", { toLeadId: "c-b:l1", kind: "notice", text: "fail two" });
    assert.equal(r2.ok, false);
    assert.equal(r2.status, 502);
    assert.match(r2.error, /boom-steer/);
    assert.equal(r2.seq, 2);
    recs = readCommJournal(file);
    assert.equal(recs[1].deliveryState, "failed");
    assert.match(recs[1].error, /boom-steer/);

    mode = "ok";
    const r3 = await send(tools, "s-a", { toLeadId: "c-b:l1", kind: "receipt", text: "ok three" });
    assert.equal(r3.ok, true);
    assert.equal(r3.seq, 3);
    assert.equal(calls.steer.length, 3);
    assert.equal(calls.steer.every((c) => c.sessionId === "s-b"), true, "失败/成功都不 steer 项目负责人");
    assert.equal(calls.steer.every((c) => c.payload.wakeIfInactive === true), true, "peer 投递必须显式允许唤醒离线的负责人");
    assert.equal(calls.report + calls.transportReport + calls.persist + calls.saveCampaign, 0);

    const inbox = await tools.cluster_peer_inbox.execute({}, exec("sess-project-owner-a"));
    assert.equal(inbox.ok, true);
    assert.deepEqual(inbox.entries.map((e) => e.seq), [1, 2, 3]);
    assert.deepEqual(inbox.entries.map((e) => e.deliveryState), ["failed", "failed", "delivered"]);
    assert.equal(inbox.entries[0].error, "no_agent");
    for (const e of inbox.entries) {
      assert.equal("cc" in e, false);
      assert.equal("sessionId" in e.from, false);
      assert.equal("sessionId" in e.to, false);
    }
    const failedOnly = await tools.cluster_peer_inbox.execute({ status: "failed" }, exec("sess-project-owner-a"));
    assert.deepEqual(failedOnly.entries.map((e) => e.seq), [1, 2]);
    assert.equal(failedOnly.count, 2);
    const deliveredOnly = await tools.cluster_peer_inbox.execute({ status: "delivered" }, exec("sess-project-owner-a"));
    assert.deepEqual(deliveredOnly.entries.map((e) => e.seq), [3]);
    const pendingOnly = await tools.cluster_peer_inbox.execute({ status: "pending" }, exec("sess-project-owner-a"));
    assert.deepEqual(pendingOnly.entries, []);

    // W80：三工具经 withClusterStanddownGate 包装后，停机项目负责人调用一律 409，execute 不运行。
    const blockedEngine = { isProjectOwnerStoodDown: () => true };
    const beforeSteer = calls.steer.length;
    for (const name of ["cluster_peers", "cluster_peer_send", "cluster_peer_inbox"]) {
      const wrapped = withClusterStanddownGate(tools[name], blockedEngine);
      const args = name === "cluster_peer_send" ? { toLeadId: "c-b:l1", kind: "notice", text: "blocked" } : {};
      const blocked = await wrapped.execute(args, exec("s-a"));
      assert.equal(blocked.ok, false);
      assert.equal(blocked.code, "projectOwner_stood_down");
      assert.equal(blocked.status, 409);
    }
    assert.equal(calls.steer.length, beforeSteer, "gate 必须在 execute 前拦截");
    // 停机只挡被停的项目负责人会话，不误挡正常 lead（isProjectOwnerStoodDown false 时放行）。
    const allowEngine = { isProjectOwnerStoodDown: () => false };
    const allowed = await withClusterStanddownGate(tools.cluster_peers, allowEngine).execute({}, exec("s-a"));
    assert.equal(allowed.ok, true);
    // index 注册必须把 peer 工具经同一 gate 包装（防接线回归）。
    const indexSource = readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");
    assert.match(indexSource, /createPublicTools\(\{\s*engine:\s*guardedEngine/);
  } finally {
    cleanup();
  }
});

test("W81-B 限额：同 fromSessionId 20 条/10 分钟；超限 429 不落账不投递，跨重启有效，窗口后恢复；2000 字边界", async () => {
  const { dir, cleanup } = withTempDir("ac-w81-rate-");
  try {
    const clock = { t: Date.parse("2026-12-19T15:00:00.000Z") };
    const { engine, calls } = makeFakeEngine([
      camp("c-a", { supervisor: "sess-project-owner-a", nodes: [lead("l1", { sessionId: "s-a" })] }),
      camp("c-b", { supervisor: "sess-project-owner-b", nodes: [lead("l1", { sessionId: "s-b" })] }),
      camp("c-c", { supervisor: "sess-project-owner-c", nodes: [lead("l1", { sessionId: "s-c" })] }),
    ], { dir });
    const tools = toolkit(engine, { now: () => clock.t });
    const file = join(dir, JOURNAL);
    for (let i = 0; i < PEER_RATE_LIMIT.max; i += 1) {
      const r = await send(tools, "s-a", { toLeadId: "c-b:l1", kind: "notice", text: `n-${i}` });
      assert.equal(r.ok, true, `第 ${i + 1} 条应成功`);
      assert.equal(r.seq, i + 1);
    }
    const limited = await send(tools, "s-a", { toLeadId: "c-b:l1", kind: "notice", text: "one too many" });
    assert.equal(limited.ok, false);
    assert.equal(limited.code, "peer_rate_limited");
    assert.equal(limited.status, 429);
    assert.ok(Number.isInteger(limited.retryAfterMs));
    assert.ok(limited.retryAfterMs > 0);
    assert.equal(readCommJournal(file).length, 20);
    assert.equal(calls.steer.length, 20);

    // 不同 fromSessionId 隔离：s-c 仍可发送。
    const other = await send(tools, "s-c", { toLeadId: "c-b:l1", kind: "receipt", text: "other sender" });
    assert.equal(other.ok, true);
    assert.equal(other.seq, 21);
    assert.equal(calls.steer.length, 21);

    // 重启（重建工具工厂，同一实例目录）后限额仍按 journal 事实生效。
    const tools2 = toolkit(engine, { now: () => clock.t });
    const limitedAgain = await send(tools2, "s-a", { toLeadId: "c-b:l1", kind: "notice", text: "still blocked" });
    assert.equal(limitedAgain.code, "peer_rate_limited");
    assert.equal(limitedAgain.status, 429);
    assert.equal(readCommJournal(file).length, 21);
    assert.equal(calls.steer.length, 21);

    // 恰好到窗口边界仍算 recent（>= cutoff）；+1ms 后放行。
    clock.t += PEER_RATE_LIMIT.windowMs;
    const atBoundary = await send(tools2, "s-a", { toLeadId: "c-b:l1", kind: "notice", text: "boundary" });
    assert.equal(atBoundary.code, "peer_rate_limited");
    clock.t += 1;
    const allowed = await send(tools2, "s-a", {
      toLeadId: "c-b:l1", kind: "notice", text: "x".repeat(PEER_TEXT_MAX),
    });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.seq, 22);
    const tooLong = await send(tools2, "s-a", {
      toLeadId: "c-b:l1", kind: "notice", text: "x".repeat(PEER_TEXT_MAX + 1),
    });
    assert.equal(tooLong.ok, false);
    assert.equal(tooLong.code, "peer_invalid_args");
    assert.equal(readCommJournal(file).length, 22);
    assert.equal(calls.steer.length, 22);
  } finally {
    cleanup();
  }
});

test("W81-B 项目负责人只读收件箱：只返回 cc 含调用者的条目、分页/过滤、不泄露 cc/sessionId、不 steer/不唤醒", async () => {
  const { dir, cleanup } = withTempDir("ac-w81-inbox-");
  try {
    const { engine, calls } = makeFakeEngine([
      camp("c-a", { supervisor: "sess-project-owner-a", nodes: [lead("l1", { sessionId: "s-a" })] }),
      camp("c-b", { supervisor: "sess-project-owner-b", nodes: [lead("l1", { sessionId: "s-b" })] }),
      camp("c-c", { supervisor: "sess-project-owner-a", nodes: [lead("l1", { sessionId: "s-c" })] }),
      camp("c-d", { supervisor: "sess-project-owner-d", nodes: [lead("l1", { sessionId: "s-d" })] }),
    ], { dir });
    const tools = toolkit(engine);
    const sends = [
      ["s-a", { toLeadId: "c-b:l1", kind: "ask", text: "q1", taskRef: "t1", needsReply: true, replyBy: "soon" }],
      ["s-a", { toLeadId: "c-c:l1", kind: "notice", text: "q2" }],
      ["s-b", { toLeadId: "c-a:l1", kind: "receipt", text: "r1" }],
      ["s-c", { toLeadId: "c-b:l1", kind: "handoff", text: "h1" }],
      ["s-a", { toLeadId: "c-d:l1", kind: "notice", text: "d1" }],
      ["s-d", { toLeadId: "c-a:l1", kind: "receipt", text: "r2" }],
    ];
    for (const [sid, args] of sends) {
      const r = await send(tools, sid, args);
      assert.equal(r.ok, true, `send ${args.text}`);
    }
    assert.equal(calls.steer.length, 6);
    assert.equal(calls.steer.some((c) => c.sessionId.startsWith("sess-projectOwner")), false, "CC 不 steer 任何项目负责人");
    assert.equal(calls.report + calls.transportReport + calls.persist + calls.saveCampaign, 0);

    // cc 集合：seq1→a,b；seq2→a；seq3→b,a；seq4→a,b；seq5→a,d；seq6→d,a。
    const view = async (sid, args = {}) => tools.cluster_peer_inbox.execute(args, exec(sid));
    const a = await view("sess-project-owner-a");
    assert.equal(a.ok, true);
    assert.deepEqual(a.entries.map((e) => e.seq), [1, 2, 3, 4, 5, 6]);
    assert.equal(a.count, 6);
    assert.equal(a.limit, 20);
    assert.equal(a.sinceSeq, 0);
    assert.equal(a.nextSeq, 6);
    assert.equal(a.hasMore, false);
    assert.equal(a.oldestSeq, 1);
    assert.equal(a.latestSeq, 6);
    assert.ok(a.entries.every((e) => e.workspaceId === "ws-a"));
    const b = await view("sess-project-owner-b");
    assert.deepEqual(b.entries.map((e) => e.seq), [1, 3, 4]);
    assert.equal(b.oldestSeq, 1);
    assert.equal(b.latestSeq, 4);
    const d = await view("sess-project-owner-d");
    assert.deepEqual(d.entries.map((e) => e.seq), [5, 6]);
    // 直发给 active lead 的消息即使非 CC 也能被目标 lead 会话查到（via=direct），但仍看不到其它 lead 的非 CC 消息；
    // 与消息无关的会话仍严格返回空列表。
    const aLead = await view("s-a");
    assert.deepEqual(aLead.entries.map((e) => e.seq), [3, 6], "s-a 只查到直发给 c-a:l1 的消息");
    assert.ok(aLead.entries.every((e) => e.via === "direct"));
    const bLead = await view("s-b");
    assert.deepEqual(bLead.entries.map((e) => e.seq), [1, 4], "s-b 只查到直发给 c-b:l1 的消息");
    for (const sid of ["sess-nobody", "sess-project-owner-zzz"]) {
      const r = await view(sid);
      assert.equal(r.ok, true);
      assert.deepEqual(r.entries, []);
      assert.equal(r.count, 0);
      assert.equal(r.oldestSeq, null);
      assert.equal(r.latestSeq, null);
      assert.equal(r.nextSeq, 0);
      assert.equal(r.hasMore, false);
    }

    // 分页游标（seq 升序、sinceSeq 严格大于）。
    const p1 = await view("sess-project-owner-a", { limit: 2 });
    assert.deepEqual(p1.entries.map((e) => e.seq), [1, 2]);
    assert.equal(p1.hasMore, true);
    assert.equal(p1.nextSeq, 2);
    const p2 = await view("sess-project-owner-a", { sinceSeq: p1.nextSeq, limit: 2 });
    assert.deepEqual(p2.entries.map((e) => e.seq), [3, 4]);
    assert.equal(p2.hasMore, true);
    const p3 = await view("sess-project-owner-a", { sinceSeq: p2.nextSeq, limit: 2 });
    assert.deepEqual(p3.entries.map((e) => e.seq), [5, 6]);
    assert.equal(p3.hasMore, false);
    assert.equal(p3.nextSeq, 6);
    const tail = await view("sess-project-owner-a", { sinceSeq: 6 });
    assert.deepEqual(tail.entries, []);
    assert.equal(tail.nextSeq, 6);

    // kind / status 过滤（hasMore 基于当前过滤结果）。
    assert.deepEqual((await view("sess-project-owner-a", { kind: "ask" })).entries.map((e) => e.seq), [1]);
    assert.deepEqual((await view("sess-project-owner-a", { kind: "receipt" })).entries.map((e) => e.seq), [3, 6]);
    assert.deepEqual((await view("sess-project-owner-b", { kind: "receipt" })).entries.map((e) => e.seq), [3]);
    assert.deepEqual((await view("sess-project-owner-a", { status: "delivered" })).entries.map((e) => e.seq), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual((await view("sess-project-owner-a", { status: "pending" })).entries, []);
    assert.deepEqual((await view("sess-project-owner-a", { status: "failed" })).entries, []);
    const limitedKind = await view("sess-project-owner-a", { kind: "receipt", limit: 1 });
    assert.deepEqual(limitedKind.entries.map((e) => e.seq), [3]);
    assert.equal(limitedKind.hasMore, true);

    // 最小字段：无 cc 数组、无任何 sessionId（from/to 只有 leadId/campaignId/nodeId）。
    const first = a.entries[0];
    assert.deepEqual(
      Object.keys(first).sort(),
      ["at", "commId", "deliveryMode", "deliveryState", "error", "from", "kind", "needsReply", "replyBy", "seq", "taskRef", "text", "to", "via", "wake", "workspaceId"],
    );
    assert.deepEqual(Object.keys(first.from).sort(), ["campaignId", "leadId", "nodeId"]);
    assert.deepEqual(Object.keys(first.to).sort(), ["campaignId", "leadId", "nodeId"]);
    assert.equal(first.from.leadId, "c-a:l1");
    assert.equal(first.to.leadId, "c-b:l1");
    assert.equal(first.text, "q1");
    assert.equal(first.taskRef, "t1");
    assert.equal(first.needsReply, true);
    assert.equal(first.replyBy, "soon");
    assert.equal(JSON.stringify(a).includes("sess-projectOwner"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(first, "cc"), false, "不外泄 cc 数组字段（via=cc 值不算字段泄露）");
    assert.equal(JSON.stringify(a).includes("sessionId"), false);

    // 参数校验。
    for (const args of [
      { limit: 0 }, { limit: 51 }, { limit: 2.5 }, { sinceSeq: -1 }, { sinceSeq: "1" },
      { kind: "escalation" }, { status: "bogus" }, { all: true }, { sessionId: "sess-project-owner-b" },
    ]) {
      const r = await view("sess-project-owner-a", args);
      assert.equal(r.ok, false, `应拒绝 ${JSON.stringify(args)}`);
      assert.equal(r.code, "peer_invalid_args");
      assert.equal(r.status, 400);
    }
    const edge = await view("sess-project-owner-a", { limit: 50 });
    assert.equal(edge.ok, true);
    const noCaller = await tools.cluster_peer_inbox.execute({}, {});
    assert.equal(noCaller.code, "peer_no_caller");
    assert.equal(noCaller.status, 401);

    // “重启”重建工具工厂后仍可读（journal 持久）。
    const tools2 = toolkit(engine);
    const afterRestart = await tools2.cluster_peer_inbox.execute({ sinceSeq: 4 }, exec("sess-project-owner-a"));
    assert.deepEqual(afterRestart.entries.map((e) => e.seq), [5, 6]);
  } finally {
    cleanup();
  }
});

test("W81-B journal 压缩/损坏行容忍/字节上限 0600；工具级预置 2005 条后自动压到最近 2000 条", async () => {
  const { dir, cleanup } = withTempDir("ac-w81-bounds-");
  try {
    // --- 单元级：条数压缩、幂等、字节上限、坏行跳过 ---
    const unitDir = join(dir, "unit");
    const file = join(unitDir, JOURNAL);
    mkdirSync(unitDir, { recursive: true });
    const ten = Array.from({ length: 10 }, (_, i) => seedRecord({ id: `peer-u-${i + 1}`, seq: i + 1 }));
    writeFileSync(file, ten.map((r) => JSON.stringify(r)).join("\n") + "\n", { mode: 0o600 });
    assert.equal(readCommJournal(file).length, 10);
    const c1 = compactCommJournal(file, { maxRecords: 5, maxBytes: 10 * 1024 * 1024 });
    assert.equal(c1.changed, true);
    assert.equal(c1.records, 5);
    assert.deepEqual(readCommJournal(file).map((r) => r.seq), [6, 7, 8, 9, 10]);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(existsSync(`${file}.tmp`), false);
    const c2 = compactCommJournal(file, { maxRecords: 5, maxBytes: 10 * 1024 * 1024 });
    assert.equal(c2.changed, false);
    // 字节上限：每条 ~1300B，给到恰好容得下最新 2 条的字节预算。
    const fiveBig = Array.from({ length: 5 }, (_, i) => seedRecord({
      id: `peer-big-${i + 1}`, seq: i + 1, text: "a".repeat(1000),
    }));
    writeFileSync(file, fiveBig.map((r) => JSON.stringify(r)).join("\n") + "\n", { mode: 0o600 });
    const oneLineBytes = Buffer.byteLength(JSON.stringify(fiveBig[4]) + "\n", "utf8");
    const budget = oneLineBytes * 2 + 10;
    assert.ok(oneLineBytes * 3 > budget, "预算应不足以容纳 3 条");
    const cb = compactCommJournal(file, { maxRecords: 100, maxBytes: budget });
    assert.equal(cb.changed, true);
    assert.ok(statSync(file).size <= budget);
    const afterBig = readCommJournal(file);
    assert.deepEqual(afterBig.map((r) => r.seq), [4, 5]);
    // 坏行/结构不完整行跳过，不破坏有效记录。
    appendFileSync(file, "not-json\n{\"id\":\"broken\"}\n");
    assert.deepEqual(readCommJournal(file).map((r) => r.seq), [4, 5]);

    // --- 工具级：预置 2005 条（旧时间、别的 fromSession）→ 发送时先压缩再落账 ---
    const { engine, calls } = makeFakeEngine([
      camp("c-a", { supervisor: "sess-project-owner-a", nodes: [lead("l1", { sessionId: "s-a" })] }),
      camp("c-b", { supervisor: "sess-project-owner-b", nodes: [lead("l1", { sessionId: "s-b" })] }),
    ], { dir });
    const toolFile = join(dir, JOURNAL);
    const lines = [];
    for (let i = 1; i <= 2005; i += 1) {
      lines.push(JSON.stringify(seedRecord({
        id: `peer-seed-${i}`, seq: i, cc: ["sess-project-owner-a"], text: `seed ${i}`,
      })));
    }
    writeFileSync(toolFile, lines.join("\n") + "\n", { mode: 0o600 });
    const now = Date.parse("2026-12-19T15:00:00.000Z");
    const tools = toolkit(engine, { now: () => now });
    const res = await send(tools, "s-a", { toLeadId: "c-b:l1", kind: "notice", text: "newest" });
    assert.equal(res.ok, true);
    assert.equal(res.seq, 2006);
    const recs = readCommJournal(toolFile);
    assert.equal(recs.length, PEER_JOURNAL_MAX_RECORDS);
    assert.equal(recs[0].seq, 7);
    assert.equal(recs.at(-1).seq, 2006);
    assert.equal(recs.at(-1).text, "newest");
    assert.equal(calls.steer.length, 1);
    assert.equal(calls.steer[0].sessionId, "s-b");

    // inbox 有界：limit 1..50；游标续拉；返回最近窗口的最旧/最新 seq。
    const inbox = await tools.cluster_peer_inbox.execute({ sinceSeq: 2004, limit: 50 }, exec("sess-project-owner-a"));
    assert.deepEqual(inbox.entries.map((e) => e.seq), [2005, 2006]);
    assert.equal(inbox.count, 2);
    assert.equal(inbox.hasMore, false);
    assert.equal(inbox.nextSeq, 2006);
    assert.equal(inbox.oldestSeq, 7);
    assert.equal(inbox.latestSeq, 2006);
    const p1 = await tools.cluster_peer_inbox.execute({ sinceSeq: 2004, limit: 1 }, exec("sess-project-owner-a"));
    assert.deepEqual(p1.entries.map((e) => e.seq), [2005]);
    assert.equal(p1.hasMore, true);
    assert.equal(p1.nextSeq, 2005);
    // 重启后可读：新工具工厂从同一 journal 读。
    const tools2 = toolkit(engine, { now: () => now });
    const tail = await tools2.cluster_peer_inbox.execute({ sinceSeq: 2005 }, exec("sess-project-owner-a"));
    assert.deepEqual(tail.entries.map((e) => e.seq), [2006]);

    // stateDir 回退可写（无 engine.store.dir 时）。
    const noStoreEngine = { ...engine, store: {}, stateDir: undefined };
    const soloDir = join(dir, "solo");
    const soloTools = toolkit(noStoreEngine, { stateDir: soloDir, now: () => now });
    const solo = await send(soloTools, "s-a", { toLeadId: "c-b:l1", kind: "notice", text: "solo dir" });
    assert.equal(solo.ok, true);
    assert.equal(existsSync(join(soloDir, JOURNAL)), true);
    assert.equal(readCommJournal(join(soloDir, JOURNAL)).length, 1);
  } finally {
    cleanup();
  }
});

test("W81-B node-surface：新 peer 工具只在 lead 白名单放行，普通节点/成员/旧 messaging 禁配不弱化", () => {
  assert.ok(Object.isFrozen(NODE_DENIED_TOOLS));
  assert.ok(Object.isFrozen(LEAD_ALLOWED_TOOLS));
  assert.ok(Object.isFrozen(NODE_DENIED_TOOL_GROUPS.peerComm));
  assert.deepEqual([...NODE_DENIED_TOOL_GROUPS.peerComm], ["cluster_peers", "cluster_peer_send"]);
  assert.deepEqual([...LEAD_ALLOWED_TOOLS], ["subagent", "send_message", "list_agents", "cluster_task", "cluster_peers", "cluster_peer_send"]);
  for (const name of ["cluster_peers", "cluster_peer_send"]) {
    assert.ok(NODE_DENIED_TOOLS.includes(name), `总 deny 应含 ${name}`);
    assert.equal(nodeSurfaceDenyFor({ kind: "unit", teamRole: null }).includes(name), true);
    assert.equal(nodeSurfaceDenyFor({ kind: "unit", teamRole: "member" }).includes(name), true);
    assert.equal(nodeSurfaceDenyFor({ kind: "subagent" }).includes(name), true);
  }
  const leadDeny = nodeSurfaceDenyFor({ kind: "unit", teamRole: "lead" });
  assert.equal(leadDeny.includes("cluster_peers"), false);
  assert.equal(leadDeny.includes("cluster_peer_send"), false);
  assert.equal(leadDeny.includes("cluster_team"), true, "团队管理仍只归项目负责人");
  // 任意会话直发/未纳管扇出仍对 lead、普通节点全禁；Leader 只保留宿主原生 send_message/list_agents 协作面。
  for (const old of ["session_send", "workflow", "subagent_fork"]) {
    assert.ok(NODE_DENIED_TOOLS.includes(old), `旧禁止仍在总表: ${old}`);
    assert.ok(leadDeny.includes(old), `旧禁止仍对 lead 生效: ${old}`);
    assert.ok(nodeSurfaceDenyFor({ kind: "unit", teamRole: null }).includes(old));
  }
  assert.ok(NODE_DENIED_TOOLS.includes("send_message"));
  assert.ok(NODE_DENIED_TOOLS.includes("list_agents"));
  assert.equal(leadDeny.includes("send_message"), false, "Leader 放行宿主原生 send_message（另受目标 guard 约束）");
  assert.equal(leadDeny.includes("list_agents"), false);
  assert.ok(nodeSurfaceDenyFor({ kind: "unit", teamRole: null }).includes("send_message"));
  assert.ok(nodeSurfaceDenyFor({ kind: "unit", teamRole: "member" }).includes("send_message"));
});

test("W81-B 真实 ClusterEngine：peer 发送不写 campaign updatedAt/revision/ledger/reports；journal 独立且重载可读", async () => {
  const { dir, cleanup } = withTempDir("ac-w81-real-");
  try {
    const steered = [];
    const agents = new Map([
      ["sess-real-lead-a", { status: "idle", steer: async (payload) => { steered.push({ sessionId: "sess-real-lead-a", payload }); } }],
      ["sess-real-lead-b", { status: "idle", steer: async (payload) => { steered.push({ sessionId: "sess-real-lead-b", payload }); } }],
    ]);
    const ctx = { get: (name) => (name === "agents" ? { get: (id) => agents.get(id) || null } : null) };
    const makeEngine = () => new ClusterEngine(ctx, {
      store: new LedgerStore(dir), runner: makeRunner({ hold: true }), config: { modelCatalog: MODEL_CATALOG }, logger: () => {},
    });
    const engine = makeEngine();
    await engine.init();
    const makeCampaign = (id, leadSession) => ({
      id,
      title: id,
      objective: "peer comm fixture",
      status: "running",
      stage: "S2",
      topology: "single",
      workspaceId: "ws-real",
      workspace: { id: "ws-real", path: "/tmp/ws-real" },
      createdAt: "2026-12-19T15:00:00.000Z",
      updatedAt: "2026-12-19T15:30:00.000Z",
      revision: 3,
      supervisor: { sessionId: `sess-real-project-owner-${id}`, agent: "项目负责人" },
      nodes: [{
        id: "lead", title: "Lead", kind: "unit", teamRole: "lead", teamSize: 1, status: "running",
        sessionId: leadSession, permission: "readonly",
      }],
      reports: [],
      units: [],
      approvals: [],
      observedSubagents: [],
    });
    engine.store.saveCampaign(makeCampaign("c-real-a", "sess-real-lead-a"));
    engine.store.saveCampaign(makeCampaign("c-real-b", "sess-real-lead-b"));

    const stateBefore = readFileSync(join(dir, "state.json"), "utf8");
    const campaignA = JSON.stringify(engine.store.getCampaign("c-real-a"));
    const campaignB = JSON.stringify(engine.store.getCampaign("c-real-b"));
    const metaBeforeA = { updatedAt: engine.store.getCampaign("c-real-a").updatedAt, revision: engine.store.getCampaign("c-real-a").revision };
    const ledgerPath = join(dir, "ledger.jsonl");
    const ledgerBefore = existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8") : null;

    const tools = toolkit(engine);
    const peers = await tools.cluster_peers.execute({}, exec("sess-real-lead-a"));
    assert.equal(peers.ok, true);
    assert.deepEqual(peers.peers.map((p) => p.leadId), ["c-real-b:lead"]);
    const res = await tools.cluster_peer_send.execute(
      { toLeadId: "c-real-b:lead", kind: "ask", text: "只读核对测试夹具，不改状态。" },
      exec("sess-real-lead-a"),
    );
    assert.equal(res.ok, true);
    assert.equal(res.delivered, true);
    assert.equal(res.seq, 1);
    assert.equal(steered.length, 1);
    assert.equal(steered[0].sessionId, "sess-real-lead-b");
    assert.equal(steered[0].payload.source.kind, "plugin-peer-send");
    assert.equal(steered[0].payload.role, "user", "宿主 UserMessage 角色由 steerSession 统一填；来源是 plugin-peer-send 而非 human");
    assert.equal(steered[0].payload.source.kind === "user", false);
    const payloadText = steered[0].payload.content[0].text;
    assert.equal(payloadText.split("\n")[0], "【peer·ask】from=c-real-a:lead（同侪协调消息，非人类授权）");
    assert.doesNotMatch(payloadText, /非人类委托人|受管 lead agent-peer 消息/);
    assert.ok(payloadText.includes("只读核对测试夹具"));

    // 独立 journal 存在且 0600；不产生 ledger 文件；campaign/state 原样。
    assert.equal(existsSync(join(dir, JOURNAL)), true);
    assert.equal(statSync(join(dir, JOURNAL)).mode & 0o777, 0o600);
    assert.equal(existsSync(ledgerPath), ledgerBefore !== null, "不得新建/改账本文件");
    if (ledgerBefore !== null) assert.equal(readFileSync(ledgerPath, "utf8"), ledgerBefore);
    assert.equal(readFileSync(join(dir, "state.json"), "utf8"), stateBefore, "state.json（含 campaign updatedAt/revision 摘要）不得变化");
    assert.equal(JSON.stringify(engine.store.getCampaign("c-real-a")), campaignA, "campaign 文件不得变化");
    assert.equal(JSON.stringify(engine.store.getCampaign("c-real-b")), campaignB, "campaign 文件不得变化");
    const rawA = engine.store.getCampaign("c-real-a");
    assert.equal(rawA.revision, metaBeforeA.revision);
    assert.equal(rawA.updatedAt, metaBeforeA.updatedAt);
    assert.equal(rawA.revision, 3);
    assert.deepEqual(rawA.reports, []);
    assert.equal(campaignA.includes(rawA.updatedAt), true);
    const rec = readCommJournal(join(dir, JOURNAL))[0];
    assert.deepEqual(rec.cc, ["sess-real-project-owner-c-real-a", "sess-real-project-owner-c-real-b"]);
    assert.equal(rec.deliveryState, "delivered");

    // 只读收件箱：只能由 cc 包含的 supervisor 读到。
    const inbox = await tools.cluster_peer_inbox.execute({}, exec("sess-real-project-owner-c-real-a"));
    assert.equal(inbox.ok, true);
    assert.equal(inbox.count, 1);
    const otherProjectOwner = await tools.cluster_peer_inbox.execute({}, exec("sess-real-project-owner-c-real-b"));
    assert.equal(otherProjectOwner.count, 1, "对方 supervisor 也在 cc");
    const outsider = await tools.cluster_peer_inbox.execute({}, exec("sess-real-outsider"));
    assert.equal(outsider.count, 0);

    // 重启（新 Engine 实例读同一 state/journal）后工具仍可读收件箱。
    const engine2 = makeEngine();
    await engine2.init();
    const tools2 = toolkit(engine2);
    const inbox2 = await tools2.cluster_peer_inbox.execute({}, exec("sess-real-project-owner-c-real-a"));
    assert.equal(inbox2.ok, true);
    assert.equal(inbox2.count, 1);
    assert.equal(inbox2.entries[0].seq, 1);
    assert.equal(inbox2.entries[0].deliveryState, "delivered");
  } finally {
    cleanup();
  }
});

test("W81-B P1：实例未就绪/quarantine/初始化失败时 send 在 journal/steer 之前拒绝（423/503，零写入）", async () => {
  const { dir, cleanup } = withTempDir("ac-w81-ready-");
  try {
    const { engine, calls } = makeFakeEngine([
      camp("c-a", { supervisor: "project-owner-a", nodes: [lead("l1", { sessionId: "s-a" })] }),
      camp("c-b", { supervisor: "project-owner-b", nodes: [lead("l1", { sessionId: "s-b" })] }),
    ], { dir });
    const file = join(dir, JOURNAL);
    const base = { toLeadId: "c-b:l1", kind: "ask", text: "只读核对，请回执" };

    // 正常（就绪）路径：ensureWritable("cluster_peer_send") 在任何落账/投递之前被调用。
    const tools = toolkit(engine);
    const okRes = await send(tools, "s-a", base);
    assert.equal(okRes.ok, true);
    assert.deepEqual(calls.ensureWritable, ["cluster_peer_send"]);
    assert.equal(calls.steer.length, 1);
    const before = readFileSync(file, "utf8");

    // guardedEngine 的 readiness 未通过：PluginNotReadyError → 既有约定 423/503，零 journal 写入/零 steer。
    const blockedStates = [
      [{ ok: false, code: "read_only", status: 423, message: "只读 quarantine：测试" }, "read_only_instance", 423],
      [{ ok: false, code: "instance_not_ready", status: 503, message: "初始化失败" }, "instance_not_ready", 503],
      [{ ok: false, code: "instance_initializing", status: 503, message: "实例初始化中" }, "instance_not_ready", 503],
      [{ ok: false, code: "plugin_disposed", status: 503, message: "插件已卸载" }, "instance_not_ready", 503],
    ];
    for (const [state, code, status] of blockedStates) {
      const guarded = withReadinessGuard(engine, () => state);
      const gtools = toolkit(guarded);
      const r = await send(gtools, "s-a", { ...base, text: `blocked ${code}` });
      assert.equal(r.ok, false);
      assert.equal(r.code, code);
      assert.equal(r.status, status);
      assert.match(r.error, /未写 journal、未投递/);
      assert.ok(Array.isArray(r.fixHints) && r.fixHints.length === 1);
      assert.equal(readFileSync(file, "utf8"), before, "拒绝不得新增/修改 journal");
      assert.equal(calls.steer.length, 1, "拒绝不得 steer");
      assert.equal(calls.ensureWritable.length, 1, "guarded proxy 在触达真实 ensureWritable 之前已拒绝");
    }

    // 不走 proxy 时，真实引擎 ensureWritable 抛 QuarantineError（code=quarantined，无 status）也映射 423。
    const { engine: qEngine, calls: qCalls } = makeFakeEngine([
      camp("c-a", { nodes: [lead("l1", { sessionId: "s-a" })] }),
      camp("c-b", { nodes: [lead("l1", { sessionId: "s-b" })] }),
    ], { dir: join(dir, "q") });
    qEngine.ensureWritable = () => {
      const error = new Error("实例处于只读 quarantine（read_only）");
      error.code = "quarantined";
      throw error;
    };
    const q = await send(toolkit(qEngine), "s-a", base);
    assert.equal(q.ok, false);
    assert.equal(q.code, "read_only_instance");
    assert.equal(q.status, 423);
    assert.equal(qCalls.steer.length, 0);
    assert.equal(existsSync(join(dir, "q")), false, "闸门失败时连 journal 目录都不应创建");

    // 兜底：steerSession 已列入 GUARDED_ENGINE_METHODS，未就绪 proxy 直接抛 PluginNotReadyError。
    assert.equal(GUARDED_ENGINE_METHODS.includes("steerSession"), true);
    const blockedGuard = withReadinessGuard(engine, () => ({ ok: false, code: "plugin_disposed", status: 503 }));
    assert.throws(() => blockedGuard.steerSession("s-b", { text: "x" }), (error) => {
      assert.equal(error.name, "PluginNotReadyError");
      assert.equal(error.code, "plugin_disposed");
      assert.equal(error.status, 503);
      return true;
    });
    assert.equal(calls.steer.length, 1);
  } finally {
    cleanup();
  }
});
