/**
 * projectOwners-view.test.js — W61：engine.projectOwnersView() 追加透传名册已有详情字段（additive）。
 * 验证 primary / tempCandidates / ended 的 objective、进度/唤醒/预算 token 等标量字段
 * 来自 project-owners.json（名册），既有字段与在岗/过期/ended 过滤语义不变。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeEngine, withTempDir } from "./fake-runner.mjs";

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

test("W61 projectOwnersView：primary 追加透传 objective/lastProgressAt/lastWakeAt/budget/tokenSpent/wakeMisses/agentName；既有字段不变；不写盘、可 JSON 序列化", () => {
  const tmp = withTempDir("ac-projectOwners-view-live-");
  try {
    const first = makeEngine(tmp.dir);
    assert.equal(first.engine.claimProjectOwner({
      workspaceId: "ws-live", sessionId: "sess-primary", agentName: "project-owner-w61", objective: "把 W61 项目负责人详情页接通",
    }).ok, true);
    assert.equal(first.engine.claimProjectOwner({ workspaceId: "ws-default", sessionId: "sess-default" }).ok, true);
    first.engine.projectOwners.createTemp({
      workspaceId: "ws-live", sessionId: "sess-temp", scope: "duty", objective: "临时值守", ttlMs: 3_600_000,
    });
    first.engine.persistProjectOwnerState();
    const projectOwnerPath = join(tmp.dir, "project-owners.json");
    const raw = readJson(projectOwnerPath);
    const p = raw.workspaces["ws-live"].primary;
    p.charterId = "charter_0123456789ab";
    p.surface = "panel";
    p.lastProgressAt = "2026-12-17T01:30:00.000Z";
    p.lastWakeAt = "2026-12-17T01:05:00.000Z";
    p.lastSeenAt = "2026-12-17T01:35:00.000Z";
    p.wakeMisses = 2;
    p.tokenSpent = 4321;
    p.budget = 120000;
    const t = raw.workspaces["ws-live"].temps[0];
    t.createdAt = "2026-12-17T01:10:00.000Z";
    t.lastSeenAt = "2026-12-17T01:20:00.000Z";
    writeFileSync(projectOwnerPath, JSON.stringify(raw));
    const before = readFileSync(projectOwnerPath, "utf8");

    const reopened = makeEngine(tmp.dir);
    assert.equal(reopened.engine.loadProjectOwnerState().loaded, true);
    const view = reopened.engine.projectOwnersView();
    const ws = view.workspaces.find((item) => item.workspaceId === "ws-live");
    assert.ok(ws);
    assert.equal(ws.mode, "primary");
    assert.equal(ws.primary.projectOwnerId, p.projectOwnerId);
    assert.equal(ws.primary.sessionId, "sess-primary");
    assert.equal(ws.primary.name, "project-owner-w61");
    assert.equal(ws.primary.state, "active");
    assert.equal(ws.primary.createdAt, p.createdAt);
    assert.equal(ws.primary.lastSeenAt, p.lastSeenAt);
    assert.equal(typeof ws.primary.occupancy, "object"); // 既有 occupancy 投影仍在
    // W61 追加透传（名册字段名 tokenSpent，不是 spentTokens）：
    assert.equal(ws.primary.agentName, "project-owner-w61");
    assert.equal(ws.primary.objective, "把 W61 项目负责人详情页接通");
    assert.equal(ws.primary.lastProgressAt, "2026-12-17T01:30:00.000Z");
    assert.equal(ws.primary.lastWakeAt, "2026-12-17T01:05:00.000Z");
    assert.equal(ws.primary.budget, 120000);
    assert.equal(ws.primary.tokenSpent, 4321);
    assert.equal(ws.primary.wakeMisses, 2);
    // 名册字段缺省/null 时按 null/0 透传，不编造。
    const defaultWs = view.workspaces.find((item) => item.workspaceId === "ws-default");
    assert.equal(defaultWs.primary.name, null);
    assert.equal(defaultWs.primary.agentName, null);
    assert.equal(defaultWs.primary.objective, null);
    assert.equal(defaultWs.primary.lastWakeAt, null);
    assert.equal(defaultWs.primary.budget, null);
    assert.equal(defaultWs.primary.tokenSpent, 0);
    assert.equal(defaultWs.primary.wakeMisses, 0);
    assert.equal(typeof defaultWs.primary.lastProgressAt, "string", "认领时写入 lastProgressAt");
    assert.deepEqual(defaultWs.ended, []);
    assert.deepEqual(ws.ended, [], "在岗 primary 不进 ended");
    // JSON 可序列化且全是标量/既有 occupancy 投影。
    const roundTrip = JSON.parse(JSON.stringify(view));
    assert.deepEqual(roundTrip, view);
    // tempCandidates 追加透传（live temp）。
    assert.equal(ws.tempCandidates.length, 1);
    const temp = ws.tempCandidates[0];
    assert.equal(temp.sessionId, "sess-temp");
    assert.equal(temp.scope, "duty");
    assert.equal(temp.projectOwnerId, t.projectOwnerId);
    assert.equal(temp.objective, "临时值守");
    assert.equal(temp.createdAt, "2026-12-17T01:10:00.000Z");
    assert.equal(temp.lastSeenAt, "2026-12-17T01:20:00.000Z");
    assert.equal(temp.expiresAt, t.expiresAt);
    // 只读：projectOwnersView 不得改 project-owners.json。
    assert.equal(readFileSync(projectOwnerPath, "utf8"), before);
  } finally {
    tmp.cleanup();
  }
});

test("W61 projectOwnersView：ended 透传 createdAt/lastSeenAt/lastProgressAt/objective/expiresAt 等；已撤销/过期 temp 仍过滤；无 primary 时 primary:null", () => {
  const tmp = withTempDir("ac-projectOwners-view-ended-");
  try {
    const first = makeEngine(tmp.dir);
    assert.equal(first.engine.claimProjectOwner({
      workspaceId: "ws-ended", sessionId: "sess-old", agentName: "project-owner-old", objective: "历史目标",
    }).ok, true);
    first.engine.projectOwners.createTemp({ workspaceId: "ws-ended", sessionId: "sess-t-revoked", scope: "duty", objective: "已撤销临时", ttlMs: 3_600_000 });
    first.engine.projectOwners.createTemp({ workspaceId: "ws-ended", sessionId: "sess-t-expired", scope: "duty", objective: "已过期临时", ttlMs: 3_600_000 });
    // ws-temp-only：只有活 temp，没有 primary。
    first.engine.projectOwners.createTemp({ workspaceId: "ws-temp-only", sessionId: "sess-only-temp", scope: "duty", objective: "单 temp 目标", ttlMs: 3_600_000 });
    first.engine.persistProjectOwnerState();
    const projectOwnerPath = join(tmp.dir, "project-owners.json");
    const raw = readJson(projectOwnerPath);
    const p = raw.workspaces["ws-ended"].primary;
    p.state = "revoked";
    p.createdAt = "2026-12-16T01:00:00.000Z";
    p.lastSeenAt = "2026-12-16T02:00:00.000Z";
    p.lastProgressAt = "2026-12-16T01:45:00.000Z";
    p.lastWakeAt = "2026-12-16T01:10:00.000Z";
    p.tokenSpent = 99;
    p.budget = null;
    const temps = raw.workspaces["ws-ended"].temps;
    const revoked = temps.find((x) => x.sessionId === "sess-t-revoked");
    revoked.state = "revoked";
    revoked.createdAt = "2026-12-16T03:00:00.000Z";
    revoked.lastSeenAt = "2026-12-16T03:10:00.000Z";
    const expired = temps.find((x) => x.sessionId === "sess-t-expired");
    expired.expiresAt = "2020-01-01T00:00:00.000Z";
    expired.createdAt = "2019-12-31T22:00:00.000Z";
    expired.lastSeenAt = "2019-12-31T22:30:00.000Z";
    writeFileSync(projectOwnerPath, JSON.stringify(raw));

    const reopened = makeEngine(tmp.dir);
    assert.equal(reopened.engine.loadProjectOwnerState().loaded, true);
    const view = reopened.engine.projectOwnersView();
    const endedWs = view.workspaces.find((item) => item.workspaceId === "ws-ended");
    assert.equal(endedWs.mode, "unclaimed");
    assert.equal(endedWs.primary, null);
    assert.deepEqual(endedWs.tempCandidates, [], "撤销/过期 temp 不进 tempCandidates");
    assert.equal(endedWs.ended.length, 3, "已结束 primary + 2 个已结束 temp");
    const endedPrimary = endedWs.ended.find((x) => x.role === "primary");
    assert.equal(endedPrimary.sessionId, "sess-old");
    assert.equal(endedPrimary.projectOwnerId, p.projectOwnerId);
    assert.equal(endedPrimary.name, "project-owner-old");
    assert.equal(endedPrimary.state, "revoked");
    assert.equal(endedPrimary.createdAt, "2026-12-16T01:00:00.000Z");
    assert.equal(endedPrimary.lastSeenAt, "2026-12-16T02:00:00.000Z");
    assert.equal(endedPrimary.lastProgressAt, "2026-12-16T01:45:00.000Z");
    assert.equal(endedPrimary.objective, "历史目标");
    assert.equal(endedPrimary.expiresAt, null);
    assert.equal(typeof endedPrimary.occupancy, "object");
    const endedRevoked = endedWs.ended.find((x) => x.sessionId === "sess-t-revoked");
    assert.equal(endedRevoked.role, "temp");
    assert.equal(endedRevoked.state, "revoked");
    assert.equal(endedRevoked.objective, "已撤销临时");
    assert.equal(endedRevoked.createdAt, "2026-12-16T03:00:00.000Z");
    assert.equal(endedRevoked.lastSeenAt, "2026-12-16T03:10:00.000Z");
    assert.equal(endedRevoked.expiresAt, revoked.expiresAt);
    assert.equal(endedRevoked.lastProgressAt, null);
    const endedExpired = endedWs.ended.find((x) => x.sessionId === "sess-t-expired");
    assert.equal(endedExpired.role, "temp");
    assert.equal(endedExpired.expiresAt, "2020-01-01T00:00:00.000Z");
    assert.equal(endedExpired.objective, "已过期临时");
    assert.equal(endedExpired.createdAt, "2019-12-31T22:00:00.000Z");
    assert.equal(endedExpired.lastSeenAt, "2019-12-31T22:30:00.000Z");
    // 只有 temp 的工作区：primary 仍为 null，tempCandidates 透传。
    const onlyWs = view.workspaces.find((item) => item.workspaceId === "ws-temp-only");
    assert.equal(onlyWs.primary, null);
    assert.equal(onlyWs.tempCandidates.length, 1);
    assert.equal(onlyWs.tempCandidates[0].objective, "单 temp 目标");
    assert.equal(typeof onlyWs.tempCandidates[0].createdAt, "string");
    assert.equal(onlyWs.tempCandidates[0].lastProgressAt, undefined, "temp 名册不存 lastProgressAt，不编造");
    assert.deepEqual(JSON.parse(JSON.stringify(view)), view);
  } finally {
    tmp.cleanup();
  }
});
