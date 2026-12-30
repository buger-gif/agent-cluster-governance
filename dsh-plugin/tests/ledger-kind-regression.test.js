/**
 * 合法账本 kind 回归：真实 CommitWriter/CommitStore 下验证
 * project_card.hidden / project_card.restored / project_owner.revoked 能真正落账。
 * 全小写是 CommitWriter 的硬约束（KIND_RE），替身 store 不会暴露大写 kind 的失败。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ClusterEngine, CommitStore } from "../lib/engine.js";
import { CommitWriter } from "../lib/commit-writer.js";
import { MODEL_CATALOG, fakeCtx, makeRunner, withTempDir } from "./fake-runner.mjs";

const FIXED = "2026-01-01T00:00:00.000Z";
const KIND = /^[a-z][a-z0-9_.-]{0,63}$/;

function makeCommitEngine(dir, ctx = fakeCtx()) {
  const writer = new CommitWriter({ stateDir: dir, instanceId: "default", now: () => new Date(FIXED) });
  writer.init();
  const store = new CommitStore(writer, { cacheLimit: 16 });
  const engine = new ClusterEngine(ctx, {
    store,
    runner: makeRunner({}),
    config: { modelCatalog: MODEL_CATALOG },
    logger: () => {},
  });
  return { writer, store, engine };
}

test("真实 CommitWriter 拒绝含大写的 kind（根因），合法小写才可落账", () => {
  const tmp = withTempDir("ac-ledger-kind-");
  try {
    const writer = new CommitWriter({ stateDir: tmp.dir, instanceId: "default", now: () => new Date(FIXED) });
    writer.init();
    for (const oldKind of [
      "projectCard.hidden", "projectOwner.revoked",
      "projectOwner.removed", "projectOwner.resume", "projectOwner.standdown",
      "projectOwner.standdown.effects", "projectOwner.standdown.hostSchedules",
      "projectOwner.thrash", "projectOwner.tick", "campaign.projectOwner.nudged",
    ]) {
      assert.throws(
        () => writer.commit({ campaignId: "journal", kind: oldKind, payload: { projectId: "project:ws-a" } }),
        (error) => error?.code === "invalid_kind",
        `旧混合大小写 kind ${oldKind} 会被 CommitWriter 拒绝，不能静默成功`,
      );
    }
    const ok = writer.commit({ campaignId: "journal", kind: "project_card.hidden", payload: { projectId: "project:ws-a" } });
    assert.ok(ok.entry?.seq >= 1);
    assert.equal(ok.entry.kind, "project_card.hidden");
    assert.equal(writer.listEntries(null).filter((entry) => entry.kind === "project_card.hidden").length, 1);
    assert.equal(writer.verify().ok, true);
  } finally {
    tmp.cleanup();
  }
});

test("真实账本：setProjectCardHidden 隐藏/恢复与 revokeProjectOwner 均 ledgerRecorded:true 且 hash 链可校验", async () => {
  const tmp = withTempDir("ac-ledger-engine-");
  try {
    const { writer, store, engine } = makeCommitEngine(tmp.dir);
    await engine.init();

    const hidden = engine.setProjectCardHidden({
      id: "project:ws-a", hidden: true, name: "中文项目甲", note: "审计归档", actor: { principalId: "owner:local" },
    });
    assert.equal(hidden.ok, true, JSON.stringify(hidden));
    assert.equal(hidden.changed, true);
    assert.equal(hidden.ledgerRecorded, true, JSON.stringify(hidden));
    const hiddenAgain = engine.setProjectCardHidden({ id: "project:ws-a", hidden: true, name: "中文项目甲" });
    assert.equal(hiddenAgain.changed, false);
    assert.equal(hiddenAgain.ledgerRecorded, undefined, "幂等不重复记账");
    const restored = engine.setProjectCardHidden({ id: "project:ws-a", hidden: false, actor: { principalId: "owner:local" } });
    assert.equal(restored.ok, true, JSON.stringify(restored));
    assert.equal(restored.changed, true);
    assert.equal(restored.ledgerRecorded, true, JSON.stringify(restored));
    const cardKinds = store.listEntries(null).filter((entry) => entry.kind.startsWith("project_card."));
    assert.deepEqual(cardKinds.map((entry) => entry.kind), ["project_card.hidden", "project_card.restored"]);
    assert.equal(cardKinds[0].payload.projectId, "project:ws-a");
    assert.equal(cardKinds[0].payload.name, "中文项目甲");
    assert.equal(cardKinds[0].payload.by, "owner:local");
    assert.equal(cardKinds[0].payload.note, "审计归档");
    assert.equal(cardKinds[1].payload.by, "owner:local");

    const claimed = engine.claimProjectOwner({
      workspaceId: "ws-中文", sessionId: "sess-old", agentName: "旧项目负责人", objective: "中文工作区交接",
    });
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    const revoked = engine.revokeProjectOwner({
      workspaceId: "ws-中文", sessionId: "sess-old", role: "primary", reason: "HANDOVER 已交清",
      actor: { principalId: "owner:local" },
    });
    assert.equal(revoked.ok, true, JSON.stringify(revoked));
    assert.equal(revoked.ledgerRecorded, true, "新 revoke 必须真正写入真实账本，不得只改名册");
    assert.equal(revoked.ledgerError, undefined);
    const revokeEntries = store.listEntries(null).filter((entry) => entry.kind === "project_owner.revoked");
    assert.equal(revokeEntries.length, 1);
    assert.equal(revokeEntries[0].payload.workspaceId, "ws-中文");
    assert.equal(revokeEntries[0].payload.sessionId, "sess-old");
    assert.equal(revokeEntries[0].payload.by, "owner:local");
    assert.equal(revokeEntries[0].payload.reason, "HANDOVER 已交清");

    const entries = store.listEntries(null);
    assert.ok(entries.length >= 3);
    assert.ok(entries.every((entry) => KIND.test(entry.kind)), "真实账本中不得出现含大写的非法 kind");
    assert.equal(writer.verify().ok, true, "追加新事件后 hash 链仍通过校验");
  } finally {
    tmp.cleanup();
  }
});

test("真实账本：setProjectParallelism 实际变更落 project.parallelism.updated，同值幂等且 hash 链可校验", async () => {
  const tmp = withTempDir("ac-ledger-parallelism-");
  try {
    const workspaceRegistry = {
      get: (id) => (id === "ws-a" ? { id: "ws-a", defaultEnvironmentId: "env-a" } : undefined),
      list: () => [{ id: "ws-a", defaultEnvironmentId: "env-a" }],
      environments: { mainDirectory: (environmentId) => (environmentId === "env-a" ? "/tmp/ac-ws-a" : "") },
    };
    const { writer, store, engine } = makeCommitEngine(tmp.dir, {
      get: (name) => (name === "workspaceRegistry" ? workspaceRegistry : null),
    });
    await engine.init();

    const saved = await engine.setProjectParallelism({
      workspaceId: "ws-a", limit: 3, actor: { principalId: "human:local" },
    });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.equal(saved.changed, true);
    assert.equal(saved.ledgerRecorded, true, "新账本 kind 必须被真实 CommitWriter 接受");
    assert.equal(saved.ledgerError, undefined);
    const events = store.listEntries(null).filter((entry) => entry.kind === "project.parallelism.updated");
    assert.equal(events.length, 1);
    assert.equal(events[0].campaignId, "journal", "不挂 campaign 的事件由 CommitStore 归一为 journal 流");
    assert.equal(events[0].payload.workspaceId, "ws-a");
    assert.equal(events[0].payload.from, 5);
    assert.equal(events[0].payload.fromConfigured, false);
    assert.equal(events[0].payload.to, 3);
    assert.equal(events[0].payload.by, "human:local");
    assert.equal(events[0].payload.at, saved.updatedAt);

    const same = await engine.setProjectParallelism({
      workspaceId: "ws-a", limit: 3, actor: { principalId: "human:local" },
    });
    assert.equal(same.ok, true, JSON.stringify(same));
    assert.equal(same.changed, false);
    assert.equal(same.ledgerRecorded, undefined, "同值幂等不重复记账");
    assert.equal(store.listEntries(null).filter((entry) => entry.kind === "project.parallelism.updated").length, 1);
    assert.equal(writer.verify().ok, true, "新事件追加后 hash 链仍通过校验");
  } finally {
    tmp.cleanup();
  }
});

test("真实账本：removeEndedProjectOwner 落 project_owner.removed，旧混合大小写 kind 不再出现", async () => {
  const tmp = withTempDir("ac-ledger-remove-");
  try {
    const { writer, store, engine } = makeCommitEngine(tmp.dir);
    await engine.init();
    const claimed = engine.claimProjectOwner({
      workspaceId: "ws-remove", sessionId: "sess-remove", agentName: "待清理项目负责人",
    });
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    // 测试铺垫：把在岗 primary 改为历史遗留 revoked 条目，让真实 remove API 能删（活体会被 409 拒绝）。
    const workspace = engine.projectOwners._workspaces.get("ws-remove");
    workspace.primary.state = "revoked";
    assert.equal(engine.persistProjectOwnerState(), true);
    const removed = engine.removeEndedProjectOwner({
      workspaceId: "ws-remove", role: "primary", projectOwnerId: workspace.primary.projectOwnerId,
      reason: "账本 kind 回归", actor: { principalId: "human:ledger" },
    });
    assert.equal(removed.ok, true, JSON.stringify(removed));
    assert.equal(removed.ledgerRecorded, true);
    assert.equal(removed.ledgerError, undefined);
    const entries = store.listEntries(null);
    const removals = entries.filter((entry) => entry.kind === "project_owner.removed");
    assert.equal(removals.length, 1);
    assert.equal(removals[0].payload.sessionId, "sess-remove");
    assert.equal(removals[0].payload.role, "primary");
    assert.equal(removals[0].payload.by, "human:ledger");
    assert.equal(removals[0].payload.reason, "账本 kind 回归");
    assert.equal(entries.some((entry) => entry.kind === "projectOwner.removed"), false);
    assert.ok(entries.every((entry) => KIND.test(entry.kind)));
    assert.equal(writer.verify().ok, true);
  } finally {
    tmp.cleanup();
  }
});

test("真实账本：standdown 落 project_owner.standdown / host_schedules / effects，resume 落 project_owner.resume", async () => {
  const tmp = withTempDir("ac-ledger-standdown-");
  try {
    const sessionId = "sess-standdown";
    const tasks = [{ id: "sch-1", status: "active", target: { kind: "session", sessionId } }];
    const schedule = {
      catalog: async () => tasks.map((task) => ({ ...task })),
    };
    const { writer, store, engine } = makeCommitEngine(tmp.dir, {
      get: (name) => (name === "schedule" ? schedule : null),
    });
    await engine.init();
    assert.equal(engine.claimProjectOwner({
      workspaceId: "ws-standdown", sessionId, agentName: "停机回归项目负责人",
    }).ok, true);
    const controlMessage = (text, id) => ({
      id, role: "user", content: [{ type: "text", text }],
      source: { kind: "user", rpcId: `rpc-${id}` },
    });

    const stopped = await engine.handleProjectOwnerInbound({
      sessionId, message: controlMessage("停止", "ledger-stop"),
    });
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(stopped.ledgerRecorded, true);
    assert.equal(stopped.hostScheduleObservationRecorded, true);
    assert.equal(engine.isProjectOwnerStoodDown(sessionId), true);

    tasks.push({ id: "sch-2", status: "active", target: { kind: "session", sessionId } });
    const swept = await engine.sweepProjectOwnerStanddownEffects();
    assert.equal(swept.projectOwners, 1);
    assert.deepEqual(swept.activeHostScheduleIds, ["sch-1", "sch-2"]);

    const resumed = await engine.handleProjectOwnerInbound({
      sessionId, message: controlMessage("恢复", "ledger-resume"),
    });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.changed, true);
    assert.equal(engine.isProjectOwnerStoodDown(sessionId), false);

    const entries = store.listEntries(null);
    const kinds = entries.map((entry) => entry.kind);
    assert.equal(kinds.filter((kind) => kind === "project_owner.standdown").length, 1);
    assert.equal(kinds.filter((kind) => kind === "project_owner.standdown.host_schedules").length, 1);
    assert.equal(kinds.filter((kind) => kind === "project_owner.standdown.effects").length, 1);
    assert.equal(kinds.filter((kind) => kind === "project_owner.resume").length, 1);
    for (const oldKind of [
      "projectOwner.standdown", "projectOwner.standdown.hostSchedules",
      "projectOwner.standdown.effects", "projectOwner.resume",
    ]) assert.equal(kinds.includes(oldKind), false, `不得再写旧 kind ${oldKind}`);
    const standdown = entries.find((entry) => entry.kind === "project_owner.standdown");
    assert.equal(standdown.payload.sessionId, sessionId);
    assert.equal(standdown.payload.hostScheduleObservation, "pending");
    const hostSchedules = entries.find((entry) => entry.kind === "project_owner.standdown.host_schedules");
    assert.deepEqual(hostSchedules.payload.activeHostScheduleIds, ["sch-1"]);
    const effects = entries.find((entry) => entry.kind === "project_owner.standdown.effects");
    assert.deepEqual(effects.payload.activeHostScheduleIds, ["sch-1", "sch-2"]);
    const resume = entries.find((entry) => entry.kind === "project_owner.resume");
    assert.equal(resume.payload.sessionId, sessionId);
    assert.ok(entries.every((entry) => KIND.test(entry.kind)));
    assert.equal(writer.verify().ok, true);
  } finally {
    tmp.cleanup();
  }
});

test("真实账本：tick 的 temp_expired 映射为 project_owner.temp_expired（payload.type 保留），未知 type 才落 project_owner.tick", async () => {
  const tmp = withTempDir("ac-ledger-tick-");
  try {
    const { writer, store, engine } = makeCommitEngine(tmp.dir);
    await engine.init();
    const originalTick = engine.projectOwners.tick.bind(engine.projectOwners);
    engine.projectOwners.tick = () => ({
      events: [{ type: "projectOwner.future_unknown", marker: "preserve-payload" }],
      promoted: [], expired: [],
    });
    try {
      await engine.supervisorTick(Date.parse(FIXED));
    } finally {
      engine.projectOwners.tick = originalTick;
    }
    const fallback = store.listEntries(null).filter((entry) => entry.kind === "project_owner.tick");
    assert.equal(fallback.length, 1);
    assert.equal(fallback[0].payload.type, "projectOwner.future_unknown");
    assert.equal(fallback[0].payload.marker, "preserve-payload");
    assert.equal(store.listEntries(null).some((entry) => entry.kind === "projectOwner.tick"), false);

    const created = engine.projectOwners.createTemp({
      workspaceId: "ws-temp", sessionId: "sess-temp", ttlMs: 1000, objective: "账本 tick 回归",
    });
    assert.equal(created.created, true);
    assert.equal(engine.persistProjectOwnerState(), true);
    await engine.supervisorTick(Date.parse(created.temp.expiresAt) + 1);
    const expired = store.listEntries(null).filter((entry) => entry.kind === "project_owner.temp_expired");
    assert.equal(expired.length, 1);
    assert.equal(expired[0].payload.type, "projectOwner.temp_expired", "账本 kind 变小写，内部事件 type 保持不变");
    assert.equal(expired[0].payload.sessionId, "sess-temp");
    const entries = store.listEntries(null);
    assert.equal(entries.some((entry) => entry.kind === "projectOwner.temp_expired"), false);
    assert.ok(entries.every((entry) => KIND.test(entry.kind)));
    assert.equal(writer.verify().ok, true);
  } finally {
    tmp.cleanup();
  }
});

test("真实账本：50 分钟提醒成功送达才落 campaign.project_owner.nudged 并主动 steer；thrash 409 落 project_owner.thrash", async () => {
  const tmp = withTempDir("ac-ledger-nudge-thrash-");
  try {
    const steered = [];
    const ctx = {
      get: (name) => (name === "agents"
        ? { get: (id) => (id === "sess-nudge" ? { status: "idle", steer: async (message) => { steered.push(message); } } : null) }
        : null),
    };
    const { writer, store, engine } = makeCommitEngine(tmp.dir, ctx);
    await engine.init();
    store.saveCampaign({
      id: "c-nudge", status: "running", objective: "nudge 回归", workspaceId: "ws-nudge",
      createdAt: FIXED, supervisor: { sessionId: "sess-nudge" },
      nodes: [{ id: "u1", kind: "unit", status: "running", attempts: 1, startedAt: FIXED }],
    });
    assert.equal(engine.claimProjectOwner({
      workspaceId: "ws-nudge", sessionId: "sess-nudge", agentName: "nudge 回归项目负责人",
    }).ok, true);
    const baseline = Date.parse(FIXED);
    assert.deepEqual(await engine.nudgeStaleProjectOwner(baseline), [], "首次观察只建立基线");
    const nudgeNow = Date.parse(FIXED) + 51 * 60 * 1000;
    const reminded = await engine.nudgeStaleProjectOwner(nudgeNow);
    assert.equal(reminded.length, 1);
    assert.equal(reminded[0].campaignId, "c-nudge");
    assert.equal(reminded[0].deliveredCount, 1, "成功送达 1 次");
    assert.equal(reminded[0].reportId, undefined, "50 分钟提醒不再生成 inbox report");
    const nudgedEntries = store.listEntries(null).filter((entry) => entry.kind === "campaign.project_owner.nudged");
    assert.equal(nudgedEntries.length, 1);
    assert.equal(nudgedEntries[0].payload.minutes, 51);
    assert.equal(store.listEntries(null).some((entry) => entry.kind === "campaign.projectOwner.nudged"), false);
    const after = store.getCampaign("c-nudge");
    assert.equal((after.reports || []).some((report) => report.kind === "digest"), false, "不落 inbox digest");
    assert.equal(steered.length, 1, "应主动 steer 到在岗负责人");
    assert.equal(steered[0].source.kind, "plugin-owner-progress-nudge");
    assert.equal(steered[0].id, "owner-progress-nudge:c-nudge:1");
    assert.match(steered[0].content[0].text, /独立分支/);
    assert.equal(after.events.some((event) => event.kind === "campaign.project_owner.nudged"), true);
    assert.equal(after.events.some((event) => event.kind === "campaign.projectOwner.nudged"), false);

    store.saveCampaign({
      id: "c-thrash", status: "running", objective: "同目标并行验证", workspaceId: "ws-thrash",
      createdAt: new Date().toISOString(),
    });
    assert.equal(engine.claimProjectOwner({
      workspaceId: "ws-thrash", sessionId: "sess-thrash", agentName: "thrash 回归项目负责人",
    }).ok, true);
    const thrash = engine.checkProjectOwnerThrash({ objective: "同目标并行验证" }, { id: "ws-thrash" });
    assert.equal(thrash.ok, false);
    assert.equal(thrash.status, 409);
    assert.equal(thrash.code, "projectOwner_thrash", "409 错误码保持不变");
    const thrashEntries = store.listEntries(null).filter((entry) => entry.kind === "project_owner.thrash");
    assert.equal(thrashEntries.length, 1);
    assert.deepEqual(thrashEntries[0].payload.activeCampaigns, ["c-thrash"]);
    assert.deepEqual(thrashEntries[0].payload.sameObjectiveCampaigns, ["c-thrash"]);
    assert.equal(store.listEntries(null).some((entry) => entry.kind === "projectOwner.thrash"), false);
    assert.ok(store.listEntries(null).every((entry) => KIND.test(entry.kind)));
    assert.equal(writer.verify().ok, true);
  } finally {
    tmp.cleanup();
  }
});
