/**
 * W85：在岗项目负责人名册身份撤销（人类签字触发）— 引擎持久化、HTTP 鉴权与面板接线。
 * 全部使用隔离临时目录 / 假执行器，不启动真实 DSH，也不触碰 ~/.dsh。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PanelServer } from "../lib/server.js";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { MODEL_CATALOG, makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

const TOKEN_HEADER = "x-agent-cluster-token";
const BASE = "/plugins/agent-cluster";
const REVOKE = "/api/projectOwners/revoke";

function makePost({ url, body, token }) {
  const handlers = {};
  const headers = { host: "127.0.0.1:58103" };
  if (token) headers[TOKEN_HEADER] = token;
  const req = {
    method: "POST",
    url: BASE + url,
    headers,
    socket: { remoteAddress: "127.0.0.1" },
    on(event, fn) { handlers[event] = fn; },
  };
  setImmediate(() => {
    if (body !== undefined) handlers.data?.(Buffer.from(typeof body === "string" ? body : JSON.stringify(body)));
    handlers.end?.();
  });
  return req;
}

function makeGet({ url, token }) {
  const headers = { host: "127.0.0.1:58103" };
  if (token) headers[TOKEN_HEADER] = token;
  return { method: "GET", url: BASE + url, headers, socket: { remoteAddress: "127.0.0.1" }, on() {} };
}

function makeRes() {
  const res = {
    statusCode: null, headers: null, body: "",
    writeHead(code, headers) { res.statusCode = code; res.headers = headers; },
    end(body) { res.body += body || ""; },
  };
  return res;
}

function makePanel(engine, stateDir, connection = null) {
  return new PanelServer({
    ctx: { get: (name) => (name === "connection" ? connection : null) },
    engine,
    config: { routePath: BASE, stateDir },
    logger: () => {},
  });
}

async function post(server, url, body, { token = server.token } = {}) {
  const res = makeRes();
  await server.handle(makePost({ url, body, token }), res);
  let json = null;
  try { json = JSON.parse(res.body); } catch { /* 非 JSON 保持 null */ }
  return { status: res.statusCode, json, raw: res.body };
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function makeHandoverEngine(dir) {
  const store = new LedgerStore(dir);
  const ctx = {
    get(name) {
      if (name !== "agents") return null;
      return { get: (id) => (id ? { name: `agent-${id}` } : null) };
    },
  };
  const engine = new ClusterEngine(ctx, {
    store, runner: makeRunner({}), config: { modelCatalog: MODEL_CATALOG }, logger: () => {},
  });
  return { engine, store };
}

function seedHandoverCampaign(store) {
  const now = new Date().toISOString();
  store.saveCampaign({
    id: "c-handover",
    objective: "W85 换绑权限边界",
    status: "running",
    stage: "S1",
    topology: "single",
    workspace: { id: "ws-handover", path: "/tmp/ws-handover" },
    createdAt: now,
    updatedAt: now,
    owner: { sessionId: "sess-old", name: "old" },
    singleInterface: { sessionId: "sess-old" },
    supervisor: { sessionId: "sess-old", name: "old" },
    nodes: [],
    units: [],
    approvals: [],
    questions: [],
    events: [],
    policy: {},
    taskSpec: { risk: "r1", writeMode: "readOnly" },
  }, "campaign.created", {});
}

function agentActor(sessionId) {
  return { principalId: `agent:${sessionId}`, kind: "agent", origin: "tool", trust: "host" };
}

const VERIFIED_HUMAN = Object.freeze({
  principalId: "owner:local", kind: "human", origin: "panel", trust: "verified",
});

test("W85 engine: 活 primary 撤销 → 落盘/账本/保留 campaign 绑定 → 新 session ensure 成功，旧 session 不能再 claim", async () => {
  const tmp = withTempDir("ac-w85-engine-");
  try {
    const { engine, store } = makeEngine(tmp.dir);
    const claimed = engine.claimProjectOwner({ workspaceId: "ws-1", sessionId: "sess-old", agentName: "旧项目负责人" });
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    const oldPrimary = engine.projectOwners.livePrimary("ws-1");
    assert.equal(oldPrimary.sessionId, "sess-old");
    store.saveCampaign({
      id: "c-keep", status: "running", objective: "保持绑定",
      workspace: { id: "ws-1", path: "/tmp/ws-1" },
      supervisor: { sessionId: "sess-old", agent: "旧项目负责人" },
    });
    const campaignBefore = JSON.stringify(store.getCampaign("c-keep"));
    const projectOwnerPath = join(tmp.dir, "project-owners.json");
    const beforeDisk = readJson(projectOwnerPath);
    assert.equal(beforeDisk.workspaces["ws-1"].generation, 1);

    const result = engine.revokeProjectOwner({
      workspaceId: "ws-1", projectOwnerId: oldPrimary.projectOwnerId, sessionId: "sess-old",
      role: "primary", reason: "HANDOVER 已交清，新项目负责人接管", expectedGeneration: 1,
      actor: { principalId: "owner:local" },
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.role, "primary");
    assert.equal(result.revoked.projectOwnerId, oldPrimary.projectOwnerId);
    assert.equal(result.revoked.sessionId, "sess-old");
    assert.equal(result.revoked.state, "revoked");
    assert.equal(result.generation, 2);
    assert.equal(result.epoch, 2, "primary 撤销推进 workspace epoch");
    assert.equal(result.seq, 2, "primary 撤销推进 registry seq");
    assert.equal(result.ledgerRecorded, true);
    assert.equal(result.projectOwners.workspaces.find((ws) => ws.workspaceId === "ws-1").primary, null);
    assert.equal(engine.projectOwners.livePrimary("ws-1"), null);
    assert.equal(engine.projectOwners.workspace("ws-1").generation, 2);
    assert.equal(engine.projectOwners.snapshot().counters.revoked, 1);
    assert.equal(engine.touchProjectOwner("sess-old"), null, "旧会话不再是 active 项目负责人，touchProjectOwner 不命中");

    // 持久化：重开引擎加载 project-owners.json 后仍是已撤销状态。
    const reopened = makeEngine(tmp.dir);
    reopened.store.init();
    reopened.engine.loadProjectOwnerState();
    assert.equal(reopened.engine.projectOwners.livePrimary("ws-1"), null);
    assert.equal(reopened.engine.projectOwners.workspace("ws-1").generation, 2);
    assert.equal(readJson(projectOwnerPath).workspaces["ws-1"].primary, null);
    assert.equal(readJson(projectOwnerPath).workspaces["ws-1"].generation, 2);
    assert.equal(readJson(projectOwnerPath).epoch, 2);
    assert.equal(readJson(projectOwnerPath).seq, 2);
    const oldAfterReload = reopened.engine.claimProjectOwner({ workspaceId: "ws-1", sessionId: "sess-old", objective: "重载后旧会话再认领" });
    assert.equal(oldAfterReload.ok, false);
    assert.equal(oldAfterReload.status, 403, "重载后旧会话的永久撤销记录仍生效");
    assert.equal(oldAfterReload.code, "projectOwner_session_revoked");
    assert.equal(reopened.engine.projectOwners.workspace("ws-1").revokedSessions.length, 1);

    // 账本有且仅有一条 project_owner.revoked；hash 链仍可校验；不删除 supervisor 绑定。
    const events = store.listEntries(null).filter((entry) => entry.kind === "project_owner.revoked");
    assert.equal(events.length, 1);
    assert.equal(events[0].campaignId, null);
    assert.equal(events[0].payload.workspaceId, "ws-1");
    assert.equal(events[0].payload.role, "primary");
    assert.equal(events[0].payload.projectOwnerId, oldPrimary.projectOwnerId);
    assert.equal(events[0].payload.sessionId, "sess-old");
    assert.equal(events[0].payload.reason, "HANDOVER 已交清，新项目负责人接管");
    assert.equal(events[0].payload.by, "owner:local");
    assert.equal(events[0].payload.generation, 2);
    assert.equal(store.verify().ok, true);
    assert.equal(JSON.stringify(store.getCampaign("c-keep")), campaignBefore, "撤销名册不得改 campaign/supervisor 绑定");

    // 新会话接管 primary 成功。
    const newEnsure = engine.claimProjectOwner({ workspaceId: "ws-1", sessionId: "sess-new", objective: "新项目负责人接管" });
    assert.equal(newEnsure.ok, true, JSON.stringify(newEnsure));
    assert.equal(newEnsure.created, true);
    assert.equal(newEnsure.projectOwner.sessionId, "sess-new");
    assert.equal(engine.projectOwners.livePrimary("ws-1").sessionId, "sess-new");
    const oldEnsure = engine.claimProjectOwner({ workspaceId: "ws-1", sessionId: "sess-old", objective: "旧会话重试" });
    assert.equal(oldEnsure.ok, false);
    assert.equal(oldEnsure.code, "projectOwner_session_revoked");
    assert.equal(oldEnsure.status, 403);
    assert.equal(engine.projectOwners.livePrimary("ws-1").sessionId, "sess-new", "旧会话不能夺回新 primary 槽位");

    // 旧 session 在任期内用过/可能有的工具权限：只读工具仍可用（现有语义不做全局 primary 鉴权），
    // 但它不再是 primary，也不能再用 ensure/claim 夺回槽位或 heartbeat 为项目负责人。
    const oldList = await engine.projectOwnerList({ workspaceId: "ws-1" });
    assert.equal(oldList.ok, true);
    assert.equal(oldList.projectOwners.length, 1);
    assert.equal(oldList.projectOwners[0].sessionId, "sess-new");
    const oldRoute = await engine.projectOwnerRoute({ workspaceId: "ws-1" });
    assert.equal(oldRoute.ok, true);
    assert.equal(oldRoute.mode, "primary");
    assert.equal(oldRoute.projectOwner.sessionId, "sess-new");
    assert.throws(() => engine.projectOwners.heartbeat({ workspaceId: "ws-1", sessionId: "sess-old" }), (error) => error.code === "projectOwner_not_found" && error.status === 404);
    assert.equal(engine.touchProjectOwner("sess-old"), null);
  } finally {
    tmp.cleanup();
  }
});

test("W85 handover: 撤销旧 supervisor 后旧身份不能再 reassign；接管的新在任 primary 与已验证人类可以，其他 agent 403", async () => {
  const tmp = withTempDir("ac-w85-reassign-");
  try {
    const { engine, store } = makeHandoverEngine(tmp.dir);
    await engine.init();
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-handover", sessionId: "sess-old", agentName: "旧项目负责人" }).ok, true);
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-other", sessionId: "sess-other-primary", agentName: "别区项目负责人" }).ok, true);
    seedHandoverCampaign(store);
    const before = JSON.stringify(store.getCampaign("c-handover"));
    const revoked = engine.revokeProjectOwner({
      workspaceId: "ws-handover", sessionId: "sess-old", reason: "HANDOVER 交清，旧 supervisor 撤销",
    });
    assert.equal(revoked.ok, true, JSON.stringify(revoked));
    assert.equal(JSON.stringify(store.getCampaign("c-handover")), before, "撤销不自动改 supervisor 绑定");

    const rejectedAttempts = [
      ["旧 primary/supervisor 自己", "sess-old"],
      ["别的工作区的 primary", "sess-other-primary"],
      ["随机 agent", "sess-outsider"],
    ];
    for (const [label, sid] of rejectedAttempts) {
      const res = await engine.rebindSupervisor("c-handover", { sessionId: "sess-target-x", actor: agentActor(sid) });
      assert.equal(res.ok, false, label);
      assert.equal(res.status, 403, label);
      assert.equal(res.code, "rebind_not_allowed", label);
      assert.equal(store.getCampaign("c-handover").supervisor.sessionId, "sess-old", "拒绝时不得改绑");
    }
    const unverifiedHuman = await engine.rebindSupervisor("c-handover", {
      sessionId: "sess-target-x", actor: { principalId: "owner:local", kind: "human", origin: "body", trust: "unverified" },
    });
    assert.equal(unverifiedHuman.status, 403, "body 自证 human 不足以免鉴权");
    assert.equal(store.listEntries("c-handover").filter((e) => e.kind === "campaign.supervisor.rebound").length, 0);

    // 新会话正常 ensure 接管 primary（不依赖旧 supervisor 身份）。
    const newClaim = await engine.projectOwnerEnsure({ workspaceId: "ws-handover", sessionId: "sess-new", objective: "接管" });
    assert.equal(newClaim.ok, true, JSON.stringify(newClaim));
    assert.equal(engine.projectOwners.livePrimary("ws-handover").sessionId, "sess-new");
    const oldAfterTakeover = await engine.rebindSupervisor("c-handover", {
      sessionId: "sess-target-x", actor: agentActor("sess-old"),
    });
    assert.equal(oldAfterTakeover.status, 403, "有新 primary 后旧 supervisor 仍不能靠旧身份换绑");
    assert.equal(oldAfterTakeover.code, "rebind_not_allowed");

    const byNewPrimary = await engine.rebindSupervisor("c-handover", {
      sessionId: "sess-after-new", actor: agentActor("sess-new"),
    });
    assert.equal(byNewPrimary.ok, true, JSON.stringify(byNewPrimary));
    assert.equal(store.getCampaign("c-handover").supervisor.sessionId, "sess-after-new");
    assert.equal(store.getCampaign("c-handover").owner.sessionId, "sess-after-new");
    assert.equal(store.getCampaign("c-handover").singleInterface.sessionId, "sess-after-new");
    const eventsAfterNew = store.listEntries("c-handover").filter((e) => e.kind === "campaign.supervisor.rebound");
    assert.equal(eventsAfterNew.length, 1);
    assert.equal(eventsAfterNew[0].payload.actor.principalId, "agent:sess-new");
    assert.equal(eventsAfterNew[0].payload.to.supervisor.sessionId, "sess-after-new");

    const byHuman = await engine.rebindSupervisor("c-handover", {
      sessionId: "sess-after-human", actor: VERIFIED_HUMAN,
    });
    assert.equal(byHuman.ok, true, JSON.stringify(byHuman));
    assert.equal(store.getCampaign("c-handover").supervisor.sessionId, "sess-after-human");
    assert.equal(store.listEntries("c-handover").filter((e) => e.kind === "campaign.supervisor.rebound").length, 2);
    assert.equal(store.verify().ok, true);
  } finally {
    tmp.cleanup();
  }
});

test("W85 engine: 双实例同持旧快照时，A 撤销落盘后 B 不能凭旧 generation/seq 重复撤销（primary 与 temp）", async () => {
  const tmp = withTempDir("ac-w85-double-");
  const tempTmp = withTempDir("ac-w85-double-temp-");
  try {
    const a = makeEngine(tmp.dir);
    assert.equal(a.engine.claimProjectOwner({ workspaceId: "ws-double", sessionId: "sess-old", agentName: "旧项目负责人" }).ok, true);
    const b = makeEngine(tmp.dir);
    b.engine.loadProjectOwnerState(); // B 读入与 A 撤销前相同的旧快照（seq/epoch=1, generation=1）

    const first = a.engine.revokeProjectOwner({
      workspaceId: "ws-double", sessionId: "sess-old", role: "primary",
      expectedGeneration: 1, reason: "A 先撤销",
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.seq, 2);
    assert.equal(first.epoch, 2);
    const projectOwnerPath = join(tmp.dir, "project-owners.json");
    const ledgerPath = join(tmp.dir, "ledger.jsonl");
    const diskAfterA = readFileSync(projectOwnerPath, "utf8");
    const ledgerAfterA = readFileSync(ledgerPath, "utf8");

    const stale = b.engine.revokeProjectOwner({
      workspaceId: "ws-double", sessionId: "sess-old", role: "primary",
      expectedGeneration: 1, reason: "B 旧快照重复撤销",
    });
    assert.equal(stale.ok, false, "旧实例不得重复撤销");
    assert.equal(stale.status, 409);
    assert.equal(stale.code, "projectOwner_state_stale");
    assert.equal(readFileSync(projectOwnerPath, "utf8"), diskAfterA, "B 拒绝后不得改写 project-owners.json");
    assert.equal(readFileSync(ledgerPath, "utf8"), ledgerAfterA, "B 拒绝后不得追加账本");
    assert.equal(b.engine.projectOwners.livePrimary("ws-double").sessionId, "sess-old", "B 内存旧名册未变");
    const reopened = makeEngine(tmp.dir);
    reopened.store.init();
    reopened.engine.loadProjectOwnerState();
    assert.equal(reopened.store.listEntries(null).filter((e) => e.kind === "project_owner.revoked").length, 1);
    assert.equal(reopened.engine.projectOwners.livePrimary("ws-double"), null);

    // 单实例正常路径不受影响：A 在新 generation=2 上重新 ensure 得到下一代（epoch 必须大于撤销 epoch）。
    const reensured = a.engine.claimProjectOwner({ workspaceId: "ws-double", sessionId: "sess-new", agentName: "新项目负责人" });
    assert.equal(reensured.ok, true, JSON.stringify(reensured));
    assert.equal(reensured.created, true);
    assert.equal(reensured.projectOwner.sessionId, "sess-new");
    assert.equal(reensured.workspaces.workspaces.find((ws) => ws.workspaceId === "ws-double").generation, 3);
    assert.ok(a.engine.projectOwners.livePrimary("ws-double").epoch > first.epoch);
    assert.equal(a.engine.claimProjectOwner({ workspaceId: "ws-double", sessionId: "sess-old" }).code, "projectOwner_session_revoked");
    assert.equal(a.engine.claimProjectOwner({ workspaceId: "ws-double", sessionId: "sess-old" }).status, 403);

    // temp 也推进 seq/epoch：A 撤销 temp 后，B 持旧快照按旧 generation 再撤 → 409 stale，不写盘不记账。
    const ta = makeEngine(tempTmp.dir);
    assert.equal(ta.engine.claimProjectOwner({ workspaceId: "ws-dt", sessionId: "sess-p" }).ok, true);
    const created = await ta.engine.projectOwnerEnsure({ workspaceId: "ws-dt", kind: "temp", sessionId: "sess-temp", objective: "临时" });
    assert.equal(created.ok, true, JSON.stringify(created));
    const tb = makeEngine(tempTmp.dir);
    tb.engine.loadProjectOwnerState();
    const tempFirst = ta.engine.revokeProjectOwner({
      workspaceId: "ws-dt", sessionId: "sess-temp", role: "temp",
      expectedGeneration: 1, reason: "A 撤销临时项目负责人",
    });
    assert.equal(tempFirst.ok, true, JSON.stringify(tempFirst));
    assert.equal(tempFirst.generation, 1, "temp 撤销不推进 generation");
    assert.equal(tempFirst.seq, 3);
    assert.equal(tempFirst.epoch, 3);
    const tProjectOwnerPath = join(tempTmp.dir, "project-owners.json");
    const tLedgerPath = join(tempTmp.dir, "ledger.jsonl");
    const tDiskAfter = readFileSync(tProjectOwnerPath, "utf8");
    const tLedgerAfter = readFileSync(tLedgerPath, "utf8");
    const tStale = tb.engine.revokeProjectOwner({
      workspaceId: "ws-dt", sessionId: "sess-temp", role: "temp",
      expectedGeneration: 1, reason: "B 旧快照重复撤销临时项目负责人",
    });
    assert.equal(tStale.ok, false);
    assert.equal(tStale.status, 409);
    assert.equal(tStale.code, "projectOwner_state_stale");
    assert.equal(readFileSync(tProjectOwnerPath, "utf8"), tDiskAfter);
    assert.equal(readFileSync(tLedgerPath, "utf8"), tLedgerAfter);
    const tReopened = makeEngine(tempTmp.dir);
    tReopened.store.init();
    tReopened.engine.loadProjectOwnerState();
    assert.equal(tReopened.store.listEntries(null).filter((e) => e.kind === "project_owner.revoked").length, 1);
    assert.equal(ta.engine.projectOwners.livePrimary("ws-dt").sessionId, "sess-p");
    const tempAgain = await ta.engine.projectOwnerEnsure({ workspaceId: "ws-dt", kind: "temp", sessionId: "sess-temp", objective: "重新创建临时项目负责人" });
    assert.equal(tempAgain.ok, false);
    assert.equal(tempAgain.status, 403, "被撤销的 temp 会话不能再被重新创建");
    assert.equal(tempAgain.code, "projectOwner_session_revoked");
    const tempReloadedAgain = await tReopened.engine.projectOwnerEnsure({ workspaceId: "ws-dt", kind: "temp", sessionId: "sess-temp", objective: "重载后旧 temp 尝试再认领" });
    assert.equal(tempReloadedAgain.ok, false);
    assert.equal(tempReloadedAgain.status, 403);
    assert.equal(tempReloadedAgain.code, "projectOwner_session_revoked");
    const tempFresh = await ta.engine.projectOwnerEnsure({ workspaceId: "ws-dt", kind: "temp", sessionId: "sess-temp-fresh", objective: "新的临时会话" });
    assert.equal(tempFresh.ok, true, JSON.stringify(tempFresh));
    assert.equal(tempFresh.created, true);
    assert.ok(tempFresh.projectOwner.epoch > tempFirst.epoch, "新会话创建 temp 使用新的 epoch");
  } finally {
    tmp.cleanup();
    tempTmp.cleanup();
  }
});

test("W85 engine: temp 撤销只移除该临时条目，不动 primary/generation；参数/CAS/未知/角色不匹配均为 fail-closed", async () => {
  const tmp = withTempDir("ac-w85-temp-");
  try {
    const { engine, store } = makeEngine(tmp.dir);
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-t", sessionId: "sess-p", agentName: "主项目负责人" }).ok, true);
    const created = await engine.projectOwnerEnsure({ workspaceId: "ws-t", kind: "temp", sessionId: "sess-temp", objective: "临时任务", ttlMs: 60000 });
    assert.equal(created.ok, true, JSON.stringify(created));
    const temp = created.projectOwner;
    const before = engine.projectOwners.snapshot();
    const revoked = engine.revokeProjectOwner({
      workspaceId: "ws-t", projectOwnerId: temp.projectOwnerId, role: "temp", reason: "临时任务完成，由用户撤销",
      actor: { principalId: "owner:local" },
    });
    assert.equal(revoked.ok, true, JSON.stringify(revoked));
    assert.equal(revoked.role, "temp");
    assert.equal(revoked.revoked.sessionId, "sess-temp");
    assert.equal(revoked.generation, before.workspaces["ws-t"].generation, "temp 撤销不推进 generation");
    assert.equal(engine.projectOwners.workspace("ws-t").temps.length, 0);
    assert.equal(engine.projectOwners.livePrimary("ws-t").sessionId, "sess-p");
    assert.equal(engine.projectOwners.snapshot().counters.revoked, before.counters.revoked + 1);
    assert.equal(store.listEntries(null).filter((e) => e.kind === "project_owner.revoked").length, 1);

    // 未知/参数错误/角色不匹配/CAS 不过：全部拒绝且名册、账本均不变。
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-t", sessionId: "sess-other", agentName: "不应成功" }).ok, false);
    const current = engine.projectOwners.workspace("ws-t");
    const snapshotBeforeBad = engine.projectOwners.snapshot();
    for (const bad of [
      {},
      { workspaceId: "ws-t", sessionId: "sess-p", reason: "" },
      { workspaceId: "ws-t", sessionId: "sess-p", reason: "x".repeat(301) },
      { workspaceId: "ws-t", sessionId: "sess-p", role: "boss", reason: "x" },
      { workspaceId: "ws-t", reason: "缺少标识" },
    ]) {
      const r = engine.revokeProjectOwner(bad);
      assert.equal(r.ok, false);
      assert.equal(r.status, 422, JSON.stringify(bad));
    }
    const unknown = engine.revokeProjectOwner({ workspaceId: "ws-none", sessionId: "sess-p", reason: "未知工作区" });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.code, "projectOwner_not_found");
    const roleMismatch = engine.revokeProjectOwner({ workspaceId: "ws-t", sessionId: "sess-p", role: "temp", reason: "角色不匹配" });
    assert.equal(roleMismatch.ok, false);
    assert.equal(roleMismatch.status, 404);
    const cas = engine.revokeProjectOwner({ workspaceId: "ws-t", sessionId: "sess-p", expectedGeneration: 0, reason: "CAS 已过期" });
    assert.equal(cas.ok, false);
    assert.equal(cas.status, 409);
    assert.equal(cas.code, "projectOwner_fenced");
    assert.deepEqual(engine.projectOwners.snapshot(), snapshotBeforeBad, "拒绝的撤销不得改变名册/counters");
    assert.equal(store.listEntries(null).filter((e) => e.kind === "project_owner.revoked").length, 1);
  } finally {
    tmp.cleanup();
  }
});

test("W85 engine: 落盘失败回滚内存名册且不落账；只读/磁盘已抢先为 409/503；恢复后可重试成功", () => {
  const tmp = withTempDir("ac-w85-fail-");
  try {
    const { engine, store } = makeEngine(tmp.dir);
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-f", sessionId: "sess-old", agentName: "旧项目负责人" }).ok, true);
    const before = engine.projectOwners.snapshot();
    const realPersist = engine.persistProjectOwnerState.bind(engine);
    engine.persistProjectOwnerState = () => false;
    const failed = engine.revokeProjectOwner({ workspaceId: "ws-f", sessionId: "sess-old", reason: "模拟落盘失败" });
    assert.equal(failed.ok, false);
    assert.equal(failed.status, 503);
    assert.equal(failed.code, "state_write_failed");
    assert.deepEqual(engine.projectOwners.snapshot(), before, "落盘失败必须回滚内存快照");
    assert.equal(engine.projectOwners.livePrimary("ws-f").sessionId, "sess-old");
    assert.equal(store.listEntries(null).filter((e) => e.kind === "project_owner.revoked").length, 0, "落盘失败不落账");
    engine.persistProjectOwnerState = realPersist;

    engine.readOnly = true;
    const ro = engine.revokeProjectOwner({ workspaceId: "ws-f", sessionId: "sess-old", reason: "只读" });
    assert.equal(ro.ok, false);
    assert.equal(ro.status, 503);
    assert.equal(ro.code, "state_read_only");
    assert.deepEqual(engine.projectOwners.snapshot(), before);
    engine.readOnly = false;

    const projectOwnerPath = join(tmp.dir, "project-owners.json");
    const disk = readJson(projectOwnerPath);
    disk.seq = (disk.seq || 0) + 1;
    writeFileSync(projectOwnerPath, JSON.stringify(disk));
    const stale = engine.revokeProjectOwner({ workspaceId: "ws-f", sessionId: "sess-old", reason: "磁盘被别的实例推进" });
    assert.equal(stale.ok, false);
    assert.equal(stale.status, 409);
    assert.equal(stale.code, "projectOwner_state_stale");
    assert.deepEqual(engine.projectOwners.snapshot(), before);
    assert.equal(store.listEntries(null).filter((e) => e.kind === "project_owner.revoked").length, 0);

    // 把磁盘名册恢复到内存快照；成功撤销能够落账。
    writeFileSync(projectOwnerPath, JSON.stringify(before));
    const ok = engine.revokeProjectOwner({ workspaceId: "ws-f", sessionId: "sess-old", reason: "恢复后撤销" });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.ledgerRecorded, true);
    assert.equal(engine.projectOwners.livePrimary("ws-f"), null);
    assert.equal(store.listEntries(null).filter((e) => e.kind === "project_owner.revoked").length, 1);
  } finally {
    tmp.cleanup();
  }
});

test("W85 engine: 账本 append 失败时名册撤销仍已落盘并明确返回 ledgerRecorded:false，不回滚不伪造记账", () => {
  const tmp = withTempDir("ac-w85-ledger-fail-");
  try {
    const { engine, store } = makeEngine(tmp.dir);
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-l", sessionId: "sess-l", agentName: "旧项目负责人" }).ok, true);
    const realAppend = store.append.bind(store);
    store.append = (kind, ...rest) => {
      if (kind === "project_owner.revoked") throw new Error("ledger unavailable");
      return realAppend(kind, ...rest);
    };
    const result = engine.revokeProjectOwner({ workspaceId: "ws-l", sessionId: "sess-l", reason: "账本故障场景", actor: { principalId: "owner:local" } });
    store.append = realAppend;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.ledgerRecorded, false);
    assert.match(result.ledgerError, /ledger unavailable/);
    assert.equal(engine.projectOwners.livePrimary("ws-l"), null, "名册撤销已落盘，不回滚");
    assert.equal(engine.projectOwners.workspace("ws-l").generation, 2);
    assert.equal(readJson(join(tmp.dir, "project-owners.json")).workspaces["ws-l"].primary, null);
    assert.equal(store.listEntries(null).filter((e) => e.kind === "project_owner.revoked").length, 0, "账本未写入");
    assert.equal(store.verify().ok, true);
  } finally {
    tmp.cleanup();
  }
});

test("W85 server: /api/projectOwners/revoke 拒绝未鉴权、匿名/自证 agent 与坏请求；人类 confirm+reason 成功后释放槽位并记账", async () => {
  const tmp = withTempDir("ac-w85-http-");
  try {
    const { engine, store } = makeEngine(tmp.dir);
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-http", sessionId: "sess-http", agentName: "旧项目负责人" }).ok, true);
    const server = makePanel(engine, tmp.dir);
    const good = {
      workspaceId: "ws-http", sessionId: "sess-http", role: "primary",
      reason: "HANDOVER 已交清", confirm: true, expectedGeneration: 1,
    };

    const unauth = await post(server, REVOKE, good, { token: null });
    assert.equal(unauth.status, 403);
    assert.equal(unauth.json.ok, false);
    assert.equal(engine.projectOwners.livePrimary("ws-http").sessionId, "sess-http", "未鉴权不得撤销");

    // 无 token，但 connection 层放行 = 有连接无人类身份（actorFromPanel 为 anonymous agent/unverified）。
    const anonServer = makePanel(engine, tmp.dir, { requestRejection: () => undefined });
    const forged = await post(anonServer, REVOKE, {
      ...good,
      actor: { principalId: "owner:local", kind: "human", origin: "panel", trust: "verified" },
      source: { kind: "user" }, messageId: "forged-human-message",
    }, { token: null });
    assert.equal(forged.status, 403);
    assert.equal(forged.json.code, "projectOwner_revoke_requires_human");
    assert.equal(engine.projectOwners.livePrimary("ws-http").sessionId, "sess-http");
    assert.equal(store.listEntries(null).filter((e) => e.kind === "project_owner.revoked").length, 0);

    const badJson = await post(server, REVOKE, "nope");
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.code, "invalid_json");
    for (const bad of [
      { ...good, workspaceId: "" },
      { ...good, sessionId: "", projectOwnerId: "" },
      { ...good, reason: "" },
      { ...good, reason: "   " },
      { ...good, confirm: false },
      (() => { const { confirm, ...rest } = good; return rest; })(),
      { ...good, role: "boss" },
      { ...good, expectedGeneration: -1 },
      { ...good, expectedGeneration: "1" },
    ]) {
      const res = await post(server, REVOKE, bad);
      assert.equal(res.status, 422, JSON.stringify(bad));
      assert.equal(res.json.ok, false);
    }
    assert.equal(engine.projectOwners.livePrimary("ws-http").sessionId, "sess-http", "422 不得撤销");

    const missing = await post(server, REVOKE, { ...good, sessionId: "sess-nope" });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.code, "projectOwner_not_found");
    const stale = await post(server, REVOKE, { ...good, expectedGeneration: 0 });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.code, "projectOwner_fenced");
    assert.equal(engine.projectOwners.livePrimary("ws-http").sessionId, "sess-http");
    assert.equal(store.listEntries(null).filter((e) => e.kind === "project_owner.revoked").length, 0);

    const noCap = await post(makePanel({}, tmp.dir), REVOKE, good);
    assert.equal(noCap.status, 503);
    assert.equal(noCap.json.code, "projectOwner_revoke_unavailable");

    const ok = await post(server, REVOKE, good);
    assert.equal(ok.status, 200, ok.raw);
    assert.equal(ok.json.ok, true);
    assert.equal(ok.json.role, "primary");
    assert.equal(ok.json.revoked.sessionId, "sess-http");
    assert.equal(ok.json.revoked.state, "revoked");
    assert.equal(ok.json.generation, 2);
    assert.equal(ok.json.ledgerRecorded, true);
    const wsView = ok.json.projectOwners.workspaces.find((ws) => ws.workspaceId === "ws-http");
    assert.ok(wsView);
    assert.equal(wsView.primary, null);
    assert.equal(engine.projectOwners.livePrimary("ws-http"), null);
    assert.equal(readJson(join(tmp.dir, "project-owners.json")).workspaces["ws-http"].primary, null);
    const events = store.listEntries(null).filter((e) => e.kind === "project_owner.revoked");
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.by, "owner:local");
    assert.equal(events[0].payload.reason, "HANDOVER 已交清");
    assert.equal(events[0].payload.role, "primary");
    assert.equal(store.verify().ok, true);

    const staleAgain = await post(server, REVOKE, good);
    assert.equal(staleAgain.status, 409, "重复旧 generation 的撤销被 CAS 拒绝");
    assert.equal(staleAgain.json.code, "projectOwner_fenced");
    const again = await post(server, REVOKE, { ...good, expectedGeneration: 2 });
    assert.equal(again.status, 404);
    assert.equal(again.json.code, "projectOwner_not_found");

    // 撤销后角色同区可重新 ensure；GET /api/state 的项目负责人投影反映空位。
    const reensured = engine.claimProjectOwner({ workspaceId: "ws-http", sessionId: "sess-new", objective: "新项目负责人接管" });
    assert.equal(reensured.ok, true, JSON.stringify(reensured));
    assert.equal(reensured.projectOwner.sessionId, "sess-new");
    const stateRes = makeRes();
    await server.handle(makeGet({ url: "/api/state", token: server.token }), stateRes);
    const state = JSON.parse(stateRes.body);
    const stateWs = state.projectOwners.workspaces.find((ws) => ws.workspaceId === "ws-http");
    assert.equal(stateWs.primary.sessionId, "sess-new");

    // 账本 append 失败：server 仍 200/ok:true（名册撤销已落盘），但必须透出 ledgerRecorded:false + ledgerError 供 UI 警示。
    const realAppend = store.append.bind(store);
    store.append = (kind, ...rest) => {
      if (kind === "project_owner.revoked") throw new Error("ledger disk full");
      return realAppend(kind, ...rest);
    };
    const ledgerFailed = await post(server, REVOKE, {
      workspaceId: "ws-http", sessionId: "sess-new", role: "primary",
      reason: "账本故障但名册需撤销", confirm: true, expectedGeneration: 3,
    });
    store.append = realAppend;
    assert.equal(ledgerFailed.status, 200, ledgerFailed.raw);
    assert.equal(ledgerFailed.json.ok, true);
    assert.equal(ledgerFailed.json.ledgerRecorded, false);
    assert.match(ledgerFailed.json.ledgerError, /ledger disk full/);
    assert.equal(engine.projectOwners.livePrimary("ws-http"), null);
    assert.equal(store.listEntries(null).filter((e) => e.kind === "project_owner.revoked").length, 1, "失败时未多记账");
  } finally {
    tmp.cleanup();
  }
});

test("W85 panel: 在正常项目负责人详情页与旧名册卡接入二次确认/必填原因/同源 revoke 路由", () => {
  const panel = readFileSync(new URL("../web/panel.js", import.meta.url), "utf8");
  const client = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  for (const marker of [
    "renderProjectOwnerRosterManagement",
    "project-owner-roster-management",
    "project-owner-revoke-confirm",
    "project-owner-revoke-reason",
    "project-owner-revoke-confirm-ok",
    "/api/projectOwners/revoke",
    "confirm: true",
    "被撤销的会话会在本工作区永久被拒绝再次认领 primary/temp（重启后仍有效）",
    "data.ledgerRecorded === false",
    "账本 project_owner.revoked 未写入",
  ]) {
    assert.ok(panel.includes(marker), `panel.js missing ${marker}`);
    assert.ok(client.includes(marker), `client.js missing ${marker}`);
  }
  assert.match(panel, /appendIf\(card, renderProjectOwnerRosterManagement\(workspace\)\);/);
  assert.match(panel, /api\("\/api\/projectOwners\/revoke", \{ method: "POST", body: body \}\)/);
  assert.match(panel, /dock\.projectOwnerRevokeConfirm = null;\s*dock\.projectOwnerRevokeReason = "";/);
  for (const text of [panel, client]) {
    assert.ok(text.includes("新项目负责人请在目标工作区的新会话里发起合法的 cluster_task action=plan/start（该工作区无 active primary 时自动认领 primary）"), "应给出当前公开面可执行的接任路径");
    assert.ok(text.includes("已有未终态任务的 supervisor 绑定不会自动转移；接手的在岗 primary 可在会话里用 cluster_user_action action=rebind_supervisor 逐单换绑，原面板/接口入口保留。"), "应如实说明既有任务绑定与换绑边界");
    assert.equal(text.includes("cluster_projectOwner_ensure"), false, "不得再指向已退出的旧工具");
    assert.equal(text.includes("cluster_control"), false, "不得再指向已退出的旧工具");
  }
  assert.equal(panel.includes("如需转移用既有 cluster_control action=reassign"), false, "不得暗示接任新项目负责人可自行 reassign");
  assert.equal(panel.includes("请用既有 cluster_control action=reassign"), false, "不得把 reassign 交给无权的新项目负责人");
});
