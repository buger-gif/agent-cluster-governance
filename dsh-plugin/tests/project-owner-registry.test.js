import assert from "node:assert/strict";
import test from "node:test";
import {
  PROJECT_OWNERS_VERSION,
  PROJECT_OWNER_STATES,
  ProjectOwnerRegistry,
  ProjectOwnerRegistryError,
  TEMP_TTL_MS,
  projectOwnerIdFor,
  projectOwnerRegistryDigest,
} from "../lib/project-owner-registry.js";

const BASE = Date.parse("2026-01-01T00:00:00.000Z");
const SECOND = 1000;
// 旧版主项目负责人租约是 90s；远端时间（10 分钟起）都远超它，用来证明时间流逝不再影响在岗判定。
const FAR = 10 * 60 * 1000;

function clock(start = BASE) {
  let current = start;
  return {
    now: () => current,
    advance(ms) {
      current += ms;
    },
    set(ms) {
      current = ms;
    },
  };
}

function makeRegistry() {
  const c = clock();
  const registry = new ProjectOwnerRegistry({ now: c.now });
  return { registry, clock: c };
}

function ensurePrimary(registry, overrides = {}) {
  return registry.ensurePrimary({
    workspaceId: "ws-1",
    sessionId: "sess-primary",
    charterId: "charter_0123456789ab",
    ...overrides,
  });
}

test("projectOwnerIdFor: 同一 sessionId 稳定，不同 sessionId 不同", () => {
  const a = projectOwnerIdFor("sess-1");
  assert.match(a, /^projectOwner_[0-9a-f]{12}$/);
  assert.equal(a, projectOwnerIdFor("sess-1"));
  assert.notEqual(a, projectOwnerIdFor("sess-2"));
  assert.throws(() => projectOwnerIdFor(""), ProjectOwnerRegistryError);
  assert.throws(() => projectOwnerIdFor(null), ProjectOwnerRegistryError);
});

test("ensurePrimary: 创建 primary 后一直在岗，同 session 重复调用幂等刷新 lastSeenAt，第二个 session 409", () => {
  const { registry, clock: c } = makeRegistry();
  const created = ensurePrimary(registry, { agentName: "project-owner-a", objective: "推进 P0" });
  assert.equal(created.created, true);
  assert.equal(created.duplicate, false);
  assert.equal(created.primary.state, "active");
  assert.equal(created.primary.generation, 1);
  assert.equal(created.primary.agentName, "project-owner-a");
  assert.equal(created.primary.charterId, "charter_0123456789ab");
  assert.equal("leaseUntil" in created.primary, false, "新 primary 不带 leaseUntil 字段");
  assert.deepEqual(created.events.map((event) => event.type), ["projectOwner.primary_created"]);
  assert.equal(created.workspace.generation, 1);
  assert.equal(created.workspace.live, true);

  c.advance(30 * SECOND);
  const renewed = ensurePrimary(registry);
  assert.equal(renewed.created, false);
  assert.equal(renewed.duplicate, true);
  assert.equal(renewed.primary.lastSeenAt, new Date(BASE + 30 * SECOND).toISOString());
  assert.equal("leaseUntil" in renewed.primary, false);
  assert.equal(registry.seq, 1);

  assert.throws(() => ensurePrimary(registry, { sessionId: "sess-other" }), (error) => {
    assert.equal(error.code, "projectOwner_primary_exists");
    assert.equal(error.status, 409);
    assert.equal(error.details.generation, 1);
    return true;
  });
  assert.equal(registry.listWorkspaces().length, 1);
});

test("ensurePrimary: 无在岗 primary 时 expectedGeneration CAS 失败返回 409 projectOwner_fenced，用新 generation 可重新认领", () => {
  const { registry } = makeRegistry();
  ensurePrimary(registry);
  registry.revoke({ workspaceId: "ws-1", sessionId: "sess-primary", reason: "handover" });
  assert.throws(() => registry.claim({
    workspaceId: "ws-1",
    sessionId: "sess-secondary",
    expectedGeneration: 0,
  }), (error) => {
    assert.equal(error.code, "projectOwner_fenced");
    assert.equal(error.status, 409);
    assert.equal(error.details.expectedGeneration, 0);
    assert.equal(error.details.generation, 2);
    return true;
  });
  // revoke 后 generation 已前进，CAS 用新 generation 才能重新认领
  const claimed = registry.claim({
    workspaceId: "ws-1",
    sessionId: "sess-secondary",
    expectedGeneration: 2,
  });
  assert.equal(claimed.created, true);
  assert.equal(claimed.primary.generation, 3);
  assert.equal(claimed.primary.sessionId, "sess-secondary");
});

test("heartbeat: primary 只刷新 lastSeenAt/lastProgressAt；旧 generation/epoch 被 fencing 拒绝", () => {
  const { registry, clock: c } = makeRegistry();
  const created = ensurePrimary(registry);
  const { generation, epoch } = created.primary;
  c.advance(10 * SECOND);
  const beat = registry.heartbeat({ workspaceId: "ws-1", sessionId: "sess-primary", progress: true });
  assert.equal(beat.ok, true);
  assert.equal(beat.role, "primary");
  assert.equal(beat.generation, generation);
  assert.equal(beat.epoch, epoch);
  assert.equal(beat.leaseUntil, undefined, "heartbeat 不再返回 leaseUntil");
  assert.equal("leaseUntil" in registry.primaryOf("ws-1"), false);
  assert.equal(registry.primaryOf("ws-1").lastSeenAt, new Date(BASE + 10 * SECOND).toISOString());
  assert.equal(registry.primaryOf("ws-1").lastProgressAt, new Date(BASE + 10 * SECOND).toISOString());

  assert.throws(
    () => registry.heartbeat({ workspaceId: "ws-1", sessionId: "sess-primary", generation: generation - 1 }),
    (error) => {
      assert.equal(error.code, "projectOwner_fenced");
      assert.equal(error.status, 409);
      return true;
    },
  );
  assert.throws(
    () => registry.heartbeat({ workspaceId: "ws-1", sessionId: "sess-primary", epoch: epoch - 1 }),
    (error) => {
      assert.equal(error.code, "projectOwner_fenced");
      return true;
    },
  );
});

test("在岗：primary 时间过去很久且不调用任何工具，仍 live、可路由、不产生 projectOwner.absent", () => {
  const { registry, clock: c } = makeRegistry();
  const created = ensurePrimary(registry);
  // 不调用 heartbeat / ensurePrimary / 任何 touch；只让时间流逝。
  c.advance(24 * 60 * 60 * 1000);
  const live = registry.livePrimary("ws-1");
  assert.ok(live, "时间流逝不得让 primary 失效");
  assert.equal(live.projectOwnerId, created.primary.projectOwnerId);
  assert.equal(live.state, "active");
  const route = registry.route("ws-1");
  assert.equal(route.mode, "primary");
  assert.equal(route.primary.projectOwnerId, created.primary.projectOwnerId);
  const ticked = registry.tick();
  assert.deepEqual(ticked.events, []);
  assert.deepEqual(ticked.promoted, []);
  assert.deepEqual(ticked.expired, []);
  assert.equal(registry._counters.expired, 0);
  assert.equal(registry._counters.promoted, 0);
  // 同一 session 仍幂等；别的 session 仍 409（不会因时间被接管）。
  assert.equal(ensurePrimary(registry).duplicate, true);
  assert.throws(() => ensurePrimary(registry, { sessionId: "sess-other" }), (error) => {
    assert.equal(error.code, "projectOwner_primary_exists");
    return true;
  });
  // 心跳只是刷新时间戳，仍可调且不返回 410。
  const beat = registry.heartbeat({ workspaceId: "ws-1", sessionId: "sess-primary" });
  assert.equal(beat.ok, true);
  assert.equal(beat.role, "primary");
});

test("createTemp: TTL 上限 2h，scope 归一，重复 session 幂等，父项目负责人必须存在", () => {
  const { registry } = makeRegistry();
  const primary = ensurePrimary(registry).primary;
  const created = registry.createTemp({
    workspaceId: "ws-1",
    sessionId: "sess-temp-1",
    parentProjectOwnerId: primary.projectOwnerId,
    scope: ["src/a.js", "src/b.js"],
    objective: "临时并行",
  });
  assert.equal(created.created, true);
  assert.equal(created.temp.scope.length, 2);
  assert.equal(created.temp.parentProjectOwnerId, primary.projectOwnerId);
  assert.equal(created.temp.expiresAt, new Date(BASE + TEMP_TTL_MS).toISOString());
  assert.deepEqual(created.events.map((event) => event.type), ["projectOwner.temp_created"]);

  const duplicate = registry.createTemp({ workspaceId: "ws-1", sessionId: "sess-temp-1" });
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.temp.projectOwnerId, created.temp.projectOwnerId);

  assert.throws(() => registry.createTemp({ workspaceId: "ws-1", sessionId: "sess-x", ttlMs: TEMP_TTL_MS + 1 }), (error) => {
    assert.equal(error.code, "projectOwner_invalid");
    assert.equal(error.status, 422);
    assert.equal(error.details.field, "ttlMs");
    return true;
  });
  assert.throws(() => registry.createTemp({ workspaceId: "ws-1", sessionId: "sess-x", ttlMs: 10 }), ProjectOwnerRegistryError);
  assert.throws(() => registry.createTemp({ workspaceId: "ws-1", sessionId: "sess-x", parentProjectOwnerId: "projectOwner_ffffffffffff" }), ProjectOwnerRegistryError);
  assert.throws(() => registry.createTemp({ workspaceId: "ws-1", sessionId: "sess-x", scope: [] }), ProjectOwnerRegistryError);
  assert.equal(registry.workspace("ws-1").temps.length, 1);
});

test("tick: primary 时间过去很久也不失效、不被 temp 顶替；temp 到期只记过期不晋升", () => {
  const { registry, clock: c } = makeRegistry();
  const primary = ensurePrimary(registry).primary;
  c.advance(SECOND);
  const first = registry.createTemp({ workspaceId: "ws-1", sessionId: "sess-temp-1", parentProjectOwnerId: primary.projectOwnerId }).temp;
  c.advance(SECOND);
  const second = registry.createTemp({ workspaceId: "ws-1", sessionId: "sess-temp-2", parentProjectOwnerId: primary.projectOwnerId }).temp;
  assert.ok(first.createdAt < second.createdAt);

  // 时间远超旧 90s：tick 不再让 primary 过期，也不晋升任何 temp。
  c.advance(FAR);
  const epochBefore = registry.workspace("ws-1").epoch;
  const noop = registry.tick();
  assert.deepEqual(noop.events, []);
  assert.deepEqual(noop.promoted, []);
  assert.equal(registry.livePrimary("ws-1").projectOwnerId, primary.projectOwnerId);
  assert.equal(registry.workspace("ws-1").generation, primary.generation);
  assert.equal(registry.workspace("ws-1").epoch, epochBefore);
  assert.equal(registry.workspace("ws-1").temps.length, 2);

  // 把时间推到两个 temp 都到期（primary 仍不过期）：只记 projectOwner.temp_expired。
  c.advance(TEMP_TTL_MS);
  const result = registry.tick();
  assert.deepEqual(result.events.map((event) => event.type), ["projectOwner.temp_expired", "projectOwner.temp_expired"]);
  assert.deepEqual(result.expired.map((event) => event.projectOwnerId), [first.projectOwnerId, second.projectOwnerId]);
  assert.deepEqual(result.promoted, []);
  const ws = registry.workspace("ws-1");
  assert.equal(ws.primary.projectOwnerId, primary.projectOwnerId, "primary 仍是原主项目负责人");
  assert.equal(ws.primary.sessionId, "sess-primary");
  assert.equal(ws.primary.state, "active");
  assert.equal(ws.primary.generation, primary.generation);
  assert.equal(ws.primary.epoch, primary.epoch);
  assert.equal(ws.generation, primary.generation);
  assert.equal(ws.temps.length, 0);
  assert.equal(registry.route("ws-1").mode, "primary");
  assert.equal(registry._counters.expired, 2, "只计数 temp 过期");
  assert.equal(registry._counters.promoted, 0, "不再有晋升");
  // 重复 tick 幂等
  assert.deepEqual(registry.tick().events, []);
});

test("tick: 无 primary 时 temp 到期也只过期、不晋升；event 里没有 projectOwner.promoted/projectOwner.lease_expired/projectOwner.absent", () => {
  const { registry, clock: c } = makeRegistry();
  const primary = ensurePrimary(registry).primary;
  const temp = registry.createTemp({ workspaceId: "ws-1", sessionId: "sess-temp", ttlMs: 5000 }).temp;
  registry.revoke({ workspaceId: "ws-1", sessionId: "sess-primary", reason: "resign" });
  c.advance(5001);
  const result = registry.tick();
  const types = result.events.map((event) => event.type);
  assert.deepEqual(types, ["projectOwner.temp_expired"]);
  assert.deepEqual(result.promoted, []);
  assert.equal(result.expired.length, 1);
  assert.equal(result.expired[0].projectOwnerId, temp.projectOwnerId);
  assert.equal(registry.workspace("ws-1").primary, null, "temp 不得升为 primary");
  assert.equal(registry.primaryOf("ws-1"), null);
  const route = registry.route("ws-1");
  assert.equal(route.mode, "unclaimed");
  assert.equal(route.primary, null);
  assert.equal(route.tempCandidates.length, 0);
  assert.equal(primary.projectOwnerId === temp.projectOwnerId, false);
});

test("tick: temp TTL 到期移出并记 projectOwner.temp_expired，之后心跳 404；primary 仍在岗", () => {
  const { registry, clock: c } = makeRegistry();
  const primary = ensurePrimary(registry).primary;
  const temp = registry.createTemp({ workspaceId: "ws-1", sessionId: "sess-temp", ttlMs: 5000 }).temp;
  c.advance(5001);
  const result = registry.tick();
  assert.equal(result.expired.length, 1);
  assert.equal(result.expired[0].type, "projectOwner.temp_expired");
  assert.equal(result.expired[0].projectOwnerId, temp.projectOwnerId);
  assert.equal(result.expired[0].expiresAt, temp.expiresAt);
  assert.equal(registry.workspace("ws-1").temps.length, 0);
  assert.equal(registry.livePrimary("ws-1").projectOwnerId, primary.projectOwnerId, "temp 过期不影响 primary");
  // 重复 tick 幂等
  assert.equal(registry.tick().expired.length, 0);
  // 到期 temp 已被名册移出，再心跳按未知会话处理
  assert.throws(
    () => registry.heartbeat({ workspaceId: "ws-1", sessionId: "sess-temp" }),
    (error) => {
      assert.equal(error.code, "projectOwner_not_found");
      assert.equal(error.status, 404);
      return true;
    },
  );
});

test("revoke: primary 撤销后 generation 前进且不再可心跳；之后可重新 ensure；temp 撤销从名册移除", () => {
  const { registry, clock: c } = makeRegistry();
  const primary = ensurePrimary(registry).primary;
  const temp = registry.createTemp({ workspaceId: "ws-1", sessionId: "sess-temp" }).temp;
  const revokedTemp = registry.revoke({ workspaceId: "ws-1", sessionId: "sess-temp", reason: "done" });
  assert.equal(revokedTemp.revoked.state, "revoked");
  assert.equal(revokedTemp.events[0].type, "projectOwner.revoked");
  assert.equal(registry.workspace("ws-1").temps.length, 0);

  const revoked = registry.revoke({ workspaceId: "ws-1", sessionId: "sess-primary", reason: "handover" });
  assert.equal(revoked.revoked.projectOwnerId, primary.projectOwnerId);
  assert.equal(revoked.revoked.state, "revoked");
  assert.equal(registry.workspace("ws-1").generation, primary.generation + 1);
  assert.equal(registry.primaryOf("ws-1"), null);
  assert.equal(registry.livePrimary("ws-1"), null);
  assert.equal(registry.route("ws-1").mode, "unclaimed");
  assert.throws(
    () => registry.heartbeat({ workspaceId: "ws-1", sessionId: "sess-primary" }),
    (error) => {
      assert.equal(error.code, "projectOwner_not_found");
      assert.equal(error.status, 404);
      return true;
    },
  );
  assert.throws(() => registry.revoke({ workspaceId: "ws-1", sessionId: "sess-unknown" }), ProjectOwnerRegistryError);
  assert.throws(() => registry.revoke({ workspaceId: "ws-nowhere", sessionId: "sess-unknown" }), ProjectOwnerRegistryError);
  assert.equal(revokedTemp.revoked.projectOwnerId, temp.projectOwnerId);

  // 被撤销会话永久不能在该工作区再认领 primary/temp；同槽位空出后新会话仍可正常 ensure。
  assert.throws(
    () => ensurePrimary(registry, { sessionId: "sess-primary" }),
    (error) => error.code === "projectOwner_session_revoked" && error.status === 403,
  );
  assert.throws(
    () => registry.createTemp({ workspaceId: "ws-1", sessionId: "sess-temp" }),
    (error) => error.code === "projectOwner_session_revoked" && error.status === 403,
  );
  c.advance(SECOND);
  const reensured = ensurePrimary(registry, { sessionId: "sess-primary-2", agentName: "project-owner-b" });
  assert.equal(reensured.created, true);
  assert.equal(reensured.primary.sessionId, "sess-primary-2");
  assert.equal(reensured.primary.generation, primary.generation + 2);
  assert.equal(reensured.primary.epoch, registry.epoch);
  assert.ok(reensured.primary.epoch > primary.epoch);
  assert.equal(registry.livePrimary("ws-1").sessionId, "sess-primary-2");
  assert.equal(registry.route("ws-1").mode, "primary");
});

test("revoke: primary/temp 都推进 workspace epoch 与 registry seq；事件带 epoch/seq，后续 re-ensure 使用更新后的 epoch", () => {
  const { registry } = makeRegistry();
  const primary = ensurePrimary(registry).primary;
  const temp = registry.createTemp({ workspaceId: "ws-1", sessionId: "sess-temp", parentProjectOwnerId: primary.projectOwnerId }).temp;
  const before = registry.snapshot();
  assert.equal(before.seq, 2);
  assert.equal(before.workspaces["ws-1"].epoch, 2);

  const revokedTemp = registry.revoke({ workspaceId: "ws-1", sessionId: "sess-temp", reason: "done" });
  assert.equal(revokedTemp.seq, before.seq + 1);
  assert.equal(revokedTemp.epoch, before.workspaces["ws-1"].epoch + 1);
  assert.equal(revokedTemp.generation, before.workspaces["ws-1"].generation, "temp 撤销不推进 generation");
  assert.equal(revokedTemp.events[0].seq, revokedTemp.seq);
  assert.equal(revokedTemp.events[0].epoch, revokedTemp.epoch);
  assert.equal(registry.seq, revokedTemp.seq);
  assert.equal(registry.epoch, revokedTemp.epoch);
  assert.equal(registry.workspace("ws-1").epoch, revokedTemp.epoch);

  const revokedPrimary = registry.revoke({ workspaceId: "ws-1", sessionId: "sess-primary", reason: "handover" });
  assert.equal(revokedPrimary.seq, revokedTemp.seq + 1);
  assert.equal(revokedPrimary.epoch, revokedTemp.epoch + 1);
  assert.equal(revokedPrimary.generation, before.workspaces["ws-1"].generation + 1);
  assert.equal(revokedPrimary.events[0].seq, revokedPrimary.seq);
  assert.equal(revokedPrimary.events[0].epoch, revokedPrimary.epoch);
  assert.equal(revokedPrimary.events[0].generation, revokedPrimary.generation);
  assert.equal(registry.workspace("ws-1").epoch, revokedPrimary.epoch);
  assert.equal(registry.seq, revokedPrimary.seq);
  assert.equal(registry.epoch, revokedPrimary.epoch);

  const reensured = ensurePrimary(registry, { sessionId: "sess-primary-2", agentName: "new-projectOwner" });
  assert.ok(reensured.primary.epoch > revokedPrimary.epoch, "重新 ensure 的 epoch 必须大于撤销后的 epoch");
  assert.equal(reensured.created, true);
  assert.equal(revokedTemp.revoked.projectOwnerId, temp.projectOwnerId);
});

test("revokedSessions: 墓碑随快照持久、重载仍永久拒绝同工作区认领；旧文件摘要不变，非法条目 fail-closed", () => {
  const { registry, clock: c } = makeRegistry();
  const primary = ensurePrimary(registry).primary;
  const temp = registry.createTemp({ workspaceId: "ws-1", sessionId: "sess-temp" }).temp;
  const oldSnap = JSON.parse(JSON.stringify(registry.snapshot()));
  assert.equal("revokedSessions" in oldSnap.workspaces["ws-1"], false, "空墓碑不写字段，旧快照形状/摘要不变");
  const legacyRestored = ProjectOwnerRegistry.fromJSON(oldSnap, { now: c.now });
  assert.equal(projectOwnerRegistryDigest(legacyRestored), projectOwnerRegistryDigest(registry));
  assert.deepEqual(legacyRestored._workspaceFor("ws-1").revokedSessions, []);

  registry.revoke({ workspaceId: "ws-1", sessionId: "sess-primary", reason: "handover" });
  registry.revoke({ workspaceId: "ws-1", sessionId: "sess-temp", reason: "done" });
  const snap = registry.snapshot();
  assert.deepEqual(snap.workspaces["ws-1"].revokedSessions.map((item) => [item.sessionId, item.role, item.projectOwnerId]), [
    ["sess-primary", "primary", primary.projectOwnerId],
    ["sess-temp", "temp", temp.projectOwnerId],
  ]);
  const restored = ProjectOwnerRegistry.fromJSON(JSON.parse(JSON.stringify(snap)), { now: c.now });
  assert.equal(projectOwnerRegistryDigest(restored), projectOwnerRegistryDigest(registry), "墓碑参与快照摘要并往返稳定");
  assert.equal(restored.isSessionRevoked("ws-1", "sess-primary"), true);
  assert.equal(restored.isSessionRevoked("ws-1", "sess-temp"), true);
  assert.equal(restored.isSessionRevoked("ws-other", "sess-primary"), false, "只限该工作区");
  for (const action of [
    () => restored.ensurePrimary({ workspaceId: "ws-1", sessionId: "sess-primary" }),
    () => restored.ensurePrimary({ workspaceId: "ws-1", sessionId: "sess-temp" }),
    () => restored.createTemp({ workspaceId: "ws-1", sessionId: "sess-primary" }),
    () => restored.createTemp({ workspaceId: "ws-1", sessionId: "sess-temp" }),
  ]) {
    assert.throws(action, (error) => error.code === "projectOwner_session_revoked" && error.status === 403);
  }
  // 其它会话不受影响：新 primary/新 temp 都可用；新 primary 的会话也不能顺便让旧会话复活。
  const freshPrimary = restored.ensurePrimary({ workspaceId: "ws-1", sessionId: "sess-fresh" }).primary;
  assert.equal(freshPrimary.sessionId, "sess-fresh");
  const freshTemp = restored.createTemp({ workspaceId: "ws-1", sessionId: "sess-fresh-temp" }).temp;
  assert.equal(freshTemp.sessionId, "sess-fresh-temp");
  assert.equal(restored.isSessionRevoked("ws-1", "sess-fresh"), false);

  const badSid = JSON.parse(JSON.stringify(snap));
  badSid.workspaces["ws-1"].revokedSessions[0].sessionId = "";
  assert.throws(() => ProjectOwnerRegistry.fromJSON(badSid, { now: c.now }), (error) => error.code === "projectOwner_invalid");
  const badRole = JSON.parse(JSON.stringify(snap));
  badRole.workspaces["ws-1"].revokedSessions[0].role = "boss";
  assert.throws(() => ProjectOwnerRegistry.fromJSON(badRole, { now: c.now }), (error) => error.code === "projectOwner_invalid");
  const badReason = JSON.parse(JSON.stringify(snap));
  badReason.workspaces["ws-1"].revokedSessions[0].reason = "";
  assert.throws(() => ProjectOwnerRegistry.fromJSON(badReason, { now: c.now }), (error) => error.code === "projectOwner_invalid");
});

test("route: 在岗 primary 恒为 primary；无 primary 即 unclaimed（tempCandidates 仅供参考，temp 不晋升）", () => {
  const { registry, clock: c } = makeRegistry();
  assert.deepEqual(registry.route("ws-none"), {
    workspaceId: "ws-none", mode: "unclaimed", primary: null, tempCandidates: [], generation: 0, epoch: 0,
  });
  const primary = ensurePrimary(registry).primary;
  const live = registry.route("ws-1");
  assert.equal(live.mode, "primary");
  assert.equal(live.primary.projectOwnerId, primary.projectOwnerId);
  assert.equal(live.generation, 1);

  c.advance(SECOND);
  registry.createTemp({ workspaceId: "ws-1", sessionId: "sess-temp" });
  c.advance(FAR);
  const stillPrimary = registry.route("ws-1");
  assert.equal(stillPrimary.mode, "primary", "时间过去远超旧租约时长仍路由到 primary");
  assert.equal(stillPrimary.primary.sessionId, "sess-primary");
  assert.equal(stillPrimary.tempCandidates.length, 1);

  registry.revoke({ workspaceId: "ws-1", sessionId: "sess-primary", reason: "done" });
  const unclaimed = registry.route("ws-1");
  assert.equal(unclaimed.mode, "unclaimed");
  assert.equal(unclaimed.primary, null);
  assert.equal(unclaimed.tempCandidates.length, 1, "活着的 temp 仍列出，但不会被路由成 primary");
  assert.equal(unclaimed.tempCandidates[0].sessionId, "sess-temp");

  // temp 也到期后 tempCandidates 清空
  c.advance(TEMP_TTL_MS);
  const gone = registry.route("ws-1");
  assert.equal(gone.mode, "unclaimed");
  assert.equal(gone.tempCandidates.length, 0);
});

test("recordWakeMiss: 只对当前 primary 记账，重复计次", () => {
  const { registry } = makeRegistry();
  ensurePrimary(registry);
  assert.equal(registry.recordWakeMiss({ workspaceId: "ws-1", sessionId: "sess-primary" }).wakeMisses, 1);
  assert.equal(registry.recordWakeMiss({ workspaceId: "ws-1", sessionId: "sess-primary" }).wakeMisses, 2);
  assert.equal(registry.primaryOf("ws-1").wakeMisses, 2);
  assert.throws(() => registry.recordWakeMiss({ workspaceId: "ws-1", sessionId: "sess-other" }), ProjectOwnerRegistryError);
});

test("snapshot/fromJSON: 往返一致，恢复后 fencing 序号不回退，不再写出 leaseUntil", () => {
  const { registry, clock: c } = makeRegistry();
  const primary = ensurePrimary(registry).primary;
  registry.createTemp({ workspaceId: "ws-1", sessionId: "sess-temp-1", parentProjectOwnerId: primary.projectOwnerId });
  registry.createTemp({ workspaceId: "ws-2", sessionId: "sess-temp-2" });
  c.advance(SECOND);
  const snapshot = registry.snapshot();
  assert.equal(snapshot.version, PROJECT_OWNERS_VERSION);
  assert.deepEqual(Object.keys(snapshot.workspaces).sort(), ["ws-1", "ws-2"]);
  assert.equal(snapshot.seq, 3);
  assert.equal("leaseUntil" in snapshot.workspaces["ws-1"].primary, false);

  const restored = ProjectOwnerRegistry.fromJSON(JSON.parse(JSON.stringify(snapshot)), { now: c.now });
  assert.equal(projectOwnerRegistryDigest(restored), projectOwnerRegistryDigest(registry));
  assert.equal(restored.seq, 3);
  assert.equal(restored.epoch, registry.epoch);
  assert.equal(restored.primaryOf("ws-1").projectOwnerId, primary.projectOwnerId);
  // 恢复后新分配 epoch 必须大于历史值
  const created = restored.ensurePrimary({ workspaceId: "ws-2", sessionId: "sess-primary-2" });
  assert.ok(created.primary.epoch > snapshot.epoch);
});

test("fromJSON: 兼容旧名册里已过期的 leaseUntil 字段——primary 仍算在岗、可路由、可 revoke、可重新 ensure", () => {
  const now = BASE + 24 * 60 * 60 * 1000;
  const e = clock(now);
  const createdIso = new Date(BASE).toISOString();
  const expiredLease = new Date(BASE + 90 * SECOND).toISOString();
  const projectOwnerId = projectOwnerIdFor("sess-legacy");
  const raw = {
    version: 1,
    epoch: 7,
    seq: 4,
    counters: { primaryCreated: 2, tempCreated: 1, promoted: 0, expired: 1, revoked: 0 },
    workspaces: {
      "ws-legacy": {
        generation: 3,
        epoch: 6,
        primary: {
          projectOwnerId,
          sessionId: "sess-legacy",
          agentName: "老王",
          generation: 3,
          epoch: 6,
          state: "active",
          charterId: "charter_0123456789ab",
          objective: "旧数据兼容",
          createdAt: createdIso,
          lastSeenAt: createdIso,
          lastProgressAt: createdIso,
          lastWakeAt: null,
          wakeMisses: 0,
          tokenSpent: 0,
          budget: null,
          surface: null,
          leaseUntil: expiredLease,
        },
        temps: [],
      },
    },
  };
  const restored = ProjectOwnerRegistry.fromJSON(raw, { now: e.now });
  const live = restored.livePrimary("ws-legacy");
  assert.ok(live, "旧 leaseUntil 即使早已过期，primary 仍算在岗（不看时间）");
  assert.equal(live.projectOwnerId, projectOwnerId);
  assert.equal(live.state, "active");
  assert.equal(restored.route("ws-legacy").mode, "primary");
  assert.equal(restored.route("ws-legacy").primary.projectOwnerId, projectOwnerId);
  // 任何时间流逝 / tick / 不调工具都不会让它过期或产生 absent。
  e.advance(30 * 24 * 60 * 60 * 1000);
  const ticked = restored.tick();
  assert.deepEqual(ticked.events, []);
  assert.deepEqual(ticked.promoted, []);
  assert.deepEqual(ticked.expired, []);
  assert.equal(restored.livePrimary("ws-legacy").projectOwnerId, projectOwnerId);
  assert.equal(restored.route("ws-legacy").mode, "primary");
  // 新写出的快照不再带 leaseUntil，往返稳定。
  const snap = restored.snapshot();
  assert.equal("leaseUntil" in snap.workspaces["ws-legacy"].primary, false);
  const roundtrip = ProjectOwnerRegistry.fromJSON(JSON.parse(JSON.stringify(snap)), { now: e.now });
  assert.equal(projectOwnerRegistryDigest(roundtrip), projectOwnerRegistryDigest(restored));
  // 可被 revoke；之后可重新 ensure。
  const revoked = restored.revoke({ workspaceId: "ws-legacy", sessionId: "sess-legacy", reason: "legacy-handover" });
  assert.equal(revoked.revoked.projectOwnerId, projectOwnerId);
  assert.equal(revoked.revoked.state, "revoked");
  assert.equal(restored.livePrimary("ws-legacy"), null);
  const again = restored.ensurePrimary({ workspaceId: "ws-legacy", sessionId: "sess-new", agentName: "新项目负责人" });
  assert.equal(again.created, true);
  assert.equal(restored.route("ws-legacy").mode, "primary");
  assert.equal(restored.route("ws-legacy").primary.sessionId, "sess-new");
});

test("fromJSON: 兼容 temporaries 别名，非法版本/结构 fail-closed", () => {
  const nowIso = new Date(BASE).toISOString();
  const raw = {
    version: 1,
    epoch: 5,
    seq: 2,
    counters: {},
    workspaces: {
      "ws-legacy": {
        generation: 2,
        epoch: 4,
        temporaries: [{
          projectOwnerId: "projectOwner_aaaaaaaaaaaa",
          sessionId: "sess-temp",
          parentProjectOwnerId: null,
          scope: "src/**",
          objective: null,
          createdAt: nowIso,
          lastSeenAt: nowIso,
          expiresAt: new Date(BASE + TEMP_TTL_MS).toISOString(),
          generation: 2,
          epoch: 4,
          state: "active",
        }],
      },
    },
  };
  const restored = ProjectOwnerRegistry.fromJSON(raw);
  const ws = restored.workspace("ws-legacy");
  assert.equal(ws.temps.length, 1);
  assert.equal(ws.temps[0].scope, "src/**");
  assert.equal(ws.epoch, 4);
  assert.equal(restored.epoch, 5);

  assert.throws(() => ProjectOwnerRegistry.fromJSON({ version: 2, workspaces: {} }), (error) => {
    assert.equal(error.code, "projectOwner_invalid");
    return true;
  });
  assert.throws(() => ProjectOwnerRegistry.fromJSON({ version: 1, workspaces: { "ws-1": { primary: { projectOwnerId: "x" } } } }), ProjectOwnerRegistryError);
  assert.throws(() => ProjectOwnerRegistry.fromJSON({ version: 1, workspaces: [] }), ProjectOwnerRegistryError);
  assert.throws(() => new ProjectOwnerRegistry({ epoch: -1 }), ProjectOwnerRegistryError);
});

test("workspace/primaryOf 返回拷贝，外部修改不影响名册；PROJECT_OWNER_STATES 完整", () => {
  const { registry } = makeRegistry();
  const created = ensurePrimary(registry);
  const view = registry.workspace("ws-1");
  view.primary.state = "hacked";
  view.generation = 99;
  assert.equal(registry.primaryOf("ws-1").state, "active");
  assert.equal(registry.workspace("ws-1").generation, 1);
  assert.equal(registry.workspace("ws-missing"), null);
  assert.equal(registry.primaryOf("ws-missing"), null);
  assert.deepEqual([...PROJECT_OWNER_STATES], ["active", "expired", "revoked"]);
  assert.equal(created.workspace.live, true);
});

// ---------- W59（人类委托人 2026-12-16）：名册里只删「已结束」的项目负责人，真删并记 projectOwner.removed ----------

test("remove: 活着的 primary / 未到期 temp 一律拒绝（409 projectOwner_live），名册与 counters 不变", () => {
  const { registry, clock: c } = makeRegistry();
  const primary = ensurePrimary(registry).primary;
  const temp = registry.createTemp({ workspaceId: "ws-1", sessionId: "sess-temp-1", parentProjectOwnerId: primary.projectOwnerId }).temp;
  const before = registry.snapshot();
  assert.throws(() => registry.remove({ workspaceId: "ws-1", role: "primary", projectOwnerId: primary.projectOwnerId }), (error) => {
    assert.ok(error instanceof ProjectOwnerRegistryError);
    assert.equal(error.code, "projectOwner_live");
    assert.equal(error.status, 409);
    return true;
  });
  assert.throws(() => registry.remove({ workspaceId: "ws-1", role: "temp", sessionId: "sess-temp-1" }), (error) => {
    assert.equal(error.code, "projectOwner_live");
    assert.equal(error.status, 409);
    return true;
  });
  assert.deepEqual(registry.snapshot(), before, "拒绝的删除不得改名册/seq/counters");
  assert.equal(registry.snapshot().counters.removed, 0);
  // 时间流逝不会让 primary 变成可删（primary 无租约），但每个 temp 到期后即可删。
  c.advance(FAR);
  assert.throws(() => registry.remove({ workspaceId: "ws-1", role: "primary", sessionId: primary.sessionId }), (error) => {
    assert.equal(error.code, "projectOwner_live");
    return true;
  });
  assert.equal(registry.workspace("ws-1").temps.length, 1, "remove 拒绝时不得顺手 tick 掉 temp");
  assert.equal(temp.sessionId, "sess-temp-1");
});

test("remove: 参数 fail-closed——缺 workspaceId/role/标识、错误 role、未知 workspace/条目标识都报错且不改名册", () => {
  const { registry } = makeRegistry();
  const primary = ensurePrimary(registry).primary;
  const before = registry.snapshot();
  for (const bad of [
    {},
    { workspaceId: "ws-1", role: "primary" },
    { workspaceId: "ws-1", role: "temp" },
    { workspaceId: "ws-1", role: "boss", projectOwnerId: primary.projectOwnerId },
    { workspaceId: "", role: "primary", projectOwnerId: primary.projectOwnerId },
    { workspaceId: "ws-1", role: "primary", projectOwnerId: "" , sessionId: "" },
  ]) {
    assert.throws(() => registry.remove(bad), (error) => error instanceof ProjectOwnerRegistryError && error.code === "projectOwner_invalid", JSON.stringify(bad));
  }
  assert.throws(() => registry.remove({ workspaceId: "ws-missing", role: "primary", projectOwnerId: primary.projectOwnerId }), (error) => {
    assert.equal(error.code, "projectOwner_not_found");
    return true;
  });
  assert.throws(() => registry.remove({ workspaceId: "ws-1", role: "primary", projectOwnerId: "projectOwner_000000000000" }), (error) => {
    assert.equal(error.code, "projectOwner_not_found");
    return true;
  });
  assert.throws(() => registry.remove({ workspaceId: "ws-1", role: "temp", sessionId: "sess-nope" }), (error) => {
    assert.equal(error.code, "projectOwner_not_found");
    return true;
  });
  assert.deepEqual(registry.snapshot(), before);
});

test("remove: 旧文件遗留的已结束 primary 真删（工作区清空即移出、generation+1、counters.removed+1、projectOwner.removed 事件）", () => {
  const { registry } = makeRegistry();
  const primary = ensurePrimary(registry, { agentName: "project-owner-old" }).primary;
  const legacy = registry.snapshot();
  legacy.workspaces["ws-1"].primary.state = "revoked";
  const restored = ProjectOwnerRegistry.fromJSON(legacy, { now: clock().now });
  assert.equal(restored.livePrimary("ws-1"), null, "非 active primary 不再算在岗");
  assert.equal(restored.primaryOf("ws-1").state, "revoked", "旧记录仍留在名册里（直到被删除）");
  assert.equal(restored.listWorkspaces().includes("ws-1"), true, "但记录仍在名册里，等待删除");

  const result = restored.remove({ workspaceId: "ws-1", role: "primary", projectOwnerId: primary.projectOwnerId });
  assert.equal(result.workspaceId, "ws-1");
  assert.equal(result.emptied, true);
  assert.deepEqual(result.removed, { role: "primary", projectOwnerId: primary.projectOwnerId, sessionId: "sess-primary", name: "project-owner-old", state: "revoked" });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].type, "projectOwner.removed");
  assert.equal(result.events[0].workspaceId, "ws-1");
  assert.equal(result.events[0].role, "primary");
  assert.equal(result.events[0].projectOwnerId, primary.projectOwnerId);
  assert.equal(result.events[0].generation, 2);
  assert.equal(restored.listWorkspaces().includes("ws-1"), false, "删空后工作区移出名册");
  assert.deepEqual(restored.snapshot().workspaces, {});
  assert.equal(restored.route("ws-1").mode, "unclaimed");
  assert.equal(restored.snapshot().counters.removed, 1);
  assert.equal(restored.primaryOf("ws-1"), null);
});

test("remove: 已结束 primary 之后还有在岗 temp → 只删 primary，工作区保留（emptied:false），temp 仍可路由查询", () => {
  const c = clock();
  const registry = new ProjectOwnerRegistry({ now: c.now });
  const primary = ensurePrimary(registry).primary;
  const temp = registry.createTemp({ workspaceId: "ws-1", sessionId: "sess-temp-1", parentProjectOwnerId: primary.projectOwnerId }).temp;
  const raw = registry.snapshot();
  raw.workspaces["ws-1"].primary.state = "expired";
  const restored = ProjectOwnerRegistry.fromJSON(raw, { now: c.now });
  const result = restored.remove({ workspaceId: "ws-1", role: "primary", sessionId: "sess-primary" });
  assert.equal(result.emptied, false);
  assert.equal(result.removed.role, "primary");
  assert.equal(result.removed.state, "expired");
  assert.equal(restored.listWorkspaces().includes("ws-1"), true);
  assert.equal(restored.primaryOf("ws-1"), null);
  assert.equal(restored.workspace("ws-1").temps.length, 1);
  assert.equal(restored.workspace("ws-1").temps[0].projectOwnerId, temp.projectOwnerId);
  assert.equal(restored.snapshot().counters.removed, 1);
});

test("remove: 已到期的 temp（即使 tick 还没来得及移出）可按 projectOwnerId/sessionId 删除并记 projectOwner.removed(role=temp)；活着的 primary 不受影响", () => {
  const { registry, clock: c } = makeRegistry();
  const primary = ensurePrimary(registry).primary;
  const temp = registry.createTemp({ workspaceId: "ws-1", sessionId: "sess-temp-1", parentProjectOwnerId: primary.projectOwnerId, ttlMs: 60 * 1000 }).temp;
  c.advance(60 * 1000 + 1);
  // 不调用 tick/createTemp：模拟面板在 tick 之前就点了删除。
  const result = registry.remove({ workspaceId: "ws-1", role: "temp", projectOwnerId: temp.projectOwnerId });
  assert.equal(result.emptied, false);
  assert.equal(result.removed.role, "temp");
  assert.equal(result.removed.sessionId, "sess-temp-1");
  assert.equal(result.removed.projectOwnerId, temp.projectOwnerId);
  assert.equal(result.events[0].type, "projectOwner.removed");
  assert.equal(result.events[0].role, "temp");
  assert.equal(registry.workspace("ws-1").temps.length, 0);
  assert.equal(registry.primaryOf("ws-1").projectOwnerId, primary.projectOwnerId, "primary 仍活仍可路由");
  assert.equal(registry.route("ws-1").mode, "primary");
  assert.equal(registry.snapshot().counters.removed, 1);
  // 再删同一 temp → 404 projectOwner_not_found
  assert.throws(() => registry.remove({ workspaceId: "ws-1", role: "temp", sessionId: "sess-temp-1" }), (error) => error.code === "projectOwner_not_found");
});

test("remove: 已撤销 state 的 temp 与 legacy expired primary 都可删；只有 temp 的旧工作区删后 emptied:true", () => {
  const { registry } = makeRegistry();
  ensurePrimary(registry);
  registry.createTemp({ workspaceId: "ws-1", sessionId: "sess-temp-1", ttlMs: 60 * 1000 });
  const raw = registry.snapshot();
  raw.workspaces["ws-1"].primary.state = "expired";
  raw.workspaces["ws-1"].temps[0].state = "revoked";
  const restored = ProjectOwnerRegistry.fromJSON(raw, { now: () => BASE });
  const first = restored.remove({ workspaceId: "ws-1", role: "temp", projectOwnerId: raw.workspaces["ws-1"].temps[0].projectOwnerId });
  assert.equal(first.removed.state, "revoked");
  assert.equal(first.emptied, false);
  const second = restored.remove({ workspaceId: "ws-1", role: "primary", projectOwnerId: raw.workspaces["ws-1"].primary.projectOwnerId });
  assert.equal(second.emptied, true);
  assert.equal(restored.listWorkspaces().includes("ws-1"), false);
  assert.equal(restored.snapshot().counters.removed, 2);
  // 工作区被删空后，再删返回 projectOwner_not_found；同 session 之后还能重新 ensurePrimary。
  assert.throws(() => restored.remove({ workspaceId: "ws-1", role: "primary", sessionId: "sess-primary" }), (error) => error.code === "projectOwner_not_found");
  const again = restored.ensurePrimary({ workspaceId: "ws-1", sessionId: "sess-new", charterId: "charter_0123456789ab" });
  assert.equal(again.created, true);
  assert.equal(again.primary.sessionId, "sess-new");
});

test("W85 cleanup: 清理已结束条目不得删除仍有撤销墓碑的工作区，旧会话不可借名册清空复活", () => {
  const { registry } = makeRegistry();
  ensurePrimary(registry);
  registry.createTemp({ workspaceId: "ws-1", sessionId: "sess-temp-legacy", ttlMs: 60 * 1000 });
  const raw = registry.snapshot();
  raw.workspaces["ws-1"].temps[0].state = "expired";
  const restored = ProjectOwnerRegistry.fromJSON(raw, { now: () => BASE });
  restored.revoke({ workspaceId: "ws-1", sessionId: "sess-primary", reason: "handover" });
  const removed = restored.remove({ workspaceId: "ws-1", role: "temp", projectOwnerId: raw.workspaces["ws-1"].temps[0].projectOwnerId });
  assert.equal(removed.emptied, false);
  assert.equal(restored.listWorkspaces().includes("ws-1"), true);
  const snap = restored.snapshot();
  assert.equal(snap.workspaces["ws-1"].revokedSessions.length, 1);
  assert.equal(snap.workspaces["ws-1"].revokedSessions[0].sessionId, "sess-primary");
  assert.throws(() => restored.ensurePrimary({ workspaceId: "ws-1", sessionId: "sess-primary" }), (error) => error.code === "projectOwner_session_revoked" && error.status === 403);
  const reloaded = ProjectOwnerRegistry.fromJSON(snap, { now: () => BASE });
  assert.throws(() => reloaded.ensurePrimary({ workspaceId: "ws-1", sessionId: "sess-primary" }), (error) => error.code === "projectOwner_session_revoked");
  assert.equal(reloaded.ensurePrimary({ workspaceId: "ws-1", sessionId: "sess-new" }).created, true);
});
