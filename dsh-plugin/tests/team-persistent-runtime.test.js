import test from "node:test";
import assert from "node:assert/strict";
import { TeamRegistry, TeamError } from "../lib/team.js";

const FULL = ["subagent", "subagent_fork", "workflow", "cluster_team", "tools.write"];
const okReceipt = () => ({ ok: true, denied: [...FULL], verifiedAbsent: [...FULL], ignored: [], missing: [] });
const iso = (at) => new Date(at).toISOString();
const open = (registry, teamSize = 2) => registry.registerLead({
  leadSessionId: "lead-1", campaignId: "camp-1", nodeId: "node-1", unitId: "u1", teamSize, at: 100,
});
const start = (registry, child, extra = {}) => registry.onHostEvent({
  info: { id: child, parentSessionId: extra.parentSessionId ?? "lead-1", provider: "agent-cluster", label: extra.label ?? child },
  phase: "start", parent: { id: "lead-1" }, at: extra.at ?? 110, restrict: extra.restrict ?? (() => okReceipt()),
});
const end = (registry, child, at = 150) => registry.onHostEvent({
  info: { id: child, parentSessionId: "lead-1", provider: "agent-cluster" }, phase: "end", parent: { id: "lead-1" }, at,
});
const isCode = (code, check) => (error) => error instanceof TeamError && error.code === code && (!check || check(error));

test("resizeTeam：open 内增减名额并同步 capacityWeight，低于名册/关闭/非法输入均拒绝", () => {
  const registry = new TeamRegistry({ maxTeamSize: 4 });
  const team = open(registry, 2);
  assert.equal(start(registry, "child-a").accepted, true);
  assert.equal(start(registry, "child-b").accepted, true);
  end(registry, "child-a", 120);
  end(registry, "child-b", 121);

  const grown = registry.resizeTeam("lead-1", 4);
  assert.equal(grown.teamSize, 4);
  assert.equal(grown.capacityWeight, 5);
  assert.equal(grown.memberCount, 2);
  assert.equal(grown.status, "open");
  assert.equal(team.teamSize, 4);
  assert.equal(team.capacityWeight, 5);
  // 返回纯 JSON 深拷贝
  grown.teamSize = 1;
  grown.members[0].tokens.input = -1;
  assert.equal(team.teamSize, 4);
  assert.equal(team.members[0].tokens.input, 0);

  const shrunk = registry.resizeTeam("lead-1", 2);
  assert.equal(shrunk.teamSize, 2);
  assert.equal(shrunk.capacityWeight, 3);
  assert.equal(team.capacityWeight, 3);

  assert.throws(
    () => registry.resizeTeam("lead-1", 1),
    isCode("team_size_below_roster", (error) => {
      assert.equal(error.details.leadSessionId, "lead-1");
      assert.equal(error.details.teamSize, 1);
      assert.equal(error.details.memberCount, 2);
      return true;
    }),
  );
  assert.equal(team.teamSize, 2, "拒绝后不改 teamSize");
  assert.equal(team.capacityWeight, 3);

  for (const bad of [0, 5, 1.5, "2", null, undefined]) {
    assert.throws(() => registry.resizeTeam("lead-1", bad), isCode("invalid_team_size"));
  }
  assert.throws(() => registry.resizeTeam("stranger", 2), isCode("team_not_found"));

  registry.closeForLead("lead-1", { reason: "cancelled", at: 300 });
  assert.throws(
    () => registry.resizeTeam("lead-1", 1),
    isCode("team_closed", (error) => {
      assert.equal(error.details.leadSessionId, "lead-1");
      return true;
    }),
  );
  assert.equal(team.teamSize, 2, "关闭后拒绝且不改状态");
  assert.equal(team.status, "closed");
  assert.equal(team.closedAt, iso(300));
  assert.equal(team.closeReason, "cancelled");
});

test("beginTeamAssignment：拒绝运行中成员；结束后清理名册与归属，清空运行态 violations 但保留 tokens，并可重新接纳新成员", () => {
  const registry = new TeamRegistry({ maxTeamSize: 4 });
  const team = open(registry, 1);
  assert.equal(start(registry, "child-a").accepted, true);
  assert.equal(registry.rememberChildParent("child-a", "lead-1"), true);
  assert.equal(registry.rememberChildParent("stale-child", "lead-1"), true);
  assert.equal(registry.isManagedSession("child-a"), true);

  assert.throws(
    () => registry.beginTeamAssignment("lead-1", { teamSize: 2 }),
    isCode("team_members_running", (error) => {
      assert.equal(error.details.leadSessionId, "lead-1");
      return true;
    }),
  );
  assert.equal(team.members.length, 1, "拒绝后名册不动");
  assert.equal(team.teamSize, 1);
  assert.equal(registry.isManagedSession("child-a"), true);

  end(registry, "child-a", 150);
  assert.equal(team.members[0].activity, "inactive");
  // 制造一条运行态治理违规 + 一条 rejected，验证下轮交办清空运行态 violations 与 rejected。
  const overflow = start(registry, "child-over", { at: 160 });
  assert.equal(overflow.violation.code, "team_size_exceeded");
  assert.equal(team.violations.length, 1);
  assert.equal(team.rejected.length, 1);

  const tracker = {
    snapshot(id) {
      return { usage: id === "lead-1" ? { input: 10, output: 5, cached: 2 } : { input: 100, output: 20, cached: 3 } };
    },
  };
  const before = registry.snapshotTeamUsage("lead-1", { tracker });
  assert.deepEqual(before.tokens, { input: 110, output: 25, cached: 5 });

  const next = registry.beginTeamAssignment("lead-1", { teamSize: 2 });
  assert.equal(next.status, "open");
  assert.equal(next.teamSize, 2);
  assert.equal(next.capacityWeight, 3);
  assert.deepEqual(next.members, []);
  assert.deepEqual(next.rejected, []);
  assert.deepEqual(next.recoveries, []);
  assert.equal(next.memberCount, 0);
  assert.deepEqual(next.violations, [], "新交办不继承上一轮运行态违规");
  assert.deepEqual(next.tokens, { input: 110, output: 25, cached: 5 }, "累计 tokens 不清零");
  assert.deepEqual(team.members, []);
  assert.equal(team.memberCount, 0);
  assert.equal(registry.isManagedSession("child-a"), false, "旧成员归属已清理");
  assert.equal(registry.isManagedSession("child-over"), false);
  assert.equal(registry.hasSeenChild("lead-1", "child-a"), true, "续单后仍记得上轮真实收过的子代理，供应对账去重");
  assert.equal(registry.hasSeenChild("lead-1", "child-over"), true);
  assert.equal(registry.hasSeenChild("lead-1", "never-seen"), false);
  assert.equal(registry.noteSeenChild("lead-1", "seen-before-reload"), true);
  assert.equal(registry.hasSeenChild("lead-1", "seen-before-reload"), true, "热重载后可从宿主已有后代树重建对账基线");
  assert.equal(registry.memberToLead.has("child-a"), false);
  assert.equal(registry.parentForChild("child-a"), null);
  assert.equal(registry.parentForChild("stale-child"), null);

  // 名额已腾空：旧上限 1 下第二个成员必被拒，现在 teamSize=2 接纳两个新成员。
  assert.equal(start(registry, "child-b", { at: 200 }).accepted, true);
  assert.equal(start(registry, "child-c", { at: 201 }).accepted, true);
  assert.equal(team.members.length, 2);
  assert.equal(team.memberCount, 2);
  assert.equal(registry.isManagedSession("child-b"), true);
  assert.equal(registry.memberToLead.get("child-c"), "lead-1");

  // 不传 teamSize 保留当前值；非法 teamSize 拒绝且不破坏名册。
  assert.equal(registry.resizeTeam("lead-1", 4).teamSize, 4);
  end(registry, "child-b", 210);
  end(registry, "child-c", 211);
  assert.throws(() => registry.beginTeamAssignment("lead-1", { teamSize: 0 }), isCode("invalid_team_size"));
  assert.equal(team.members.length, 2);
  const kept = registry.beginTeamAssignment("lead-1");
  assert.equal(kept.teamSize, 4);
  assert.equal(kept.capacityWeight, 5);
  assert.equal(kept.violations.length, 0);

  assert.throws(() => registry.beginTeamAssignment("stranger"), isCode("team_not_found"));
  registry.closeForLead("lead-1", { reason: "cancelled", at: 300 });
  assert.throws(
    () => registry.beginTeamAssignment("lead-1", { teamSize: 2 }),
    isCode("team_closed", (error) => error.details.leadSessionId === "lead-1"),
  );
  assert.equal(team.status, "closed");
});

test("snapshotTeamUsage：汇总 lead+成员 usage/actualModel/token 但不关闭、不写收尾字段、不重复收尾", () => {
  const registry = new TeamRegistry();
  const team = open(registry, 2);
  start(registry, "child-a", { at: 101 });
  start(registry, "child-b", { at: 102 });
  end(registry, "child-a", 103);
  end(registry, "child-b", 104);
  const rows = {
    "lead-1": { usage: { input: 10, output: 5, cached: 2 }, actualModel: { provider: "lead-p", model: "lead-m" }, text: "lead private text" },
    "child-a": { usage: { input: 100, output: 20, cached: 3 }, actualModel: { provider: "member-p", model: "member-m" }, text: "member-a private text" },
    "child-b": { usage: { input: 200, output: 30, cached: 4 }, actualModel: { provider: "member-p", model: "member-bound" } },
  };
  const calls = [];
  const tracker = {
    snapshot(sessionId, baseline) {
      calls.push([sessionId, baseline]);
      return { sessionId, ...(rows[sessionId] ?? { usage: {} }) };
    },
  };
  const summary = registry.snapshotTeamUsage("lead-1", { tracker });
  assert.deepEqual(calls, [["child-a", { seq: 0, end: null }], ["child-b", { seq: 0, end: null }], ["lead-1", { seq: 0, end: null }]]);
  assert.equal(summary.status, "open");
  assert.equal(summary.resultStatus, null);
  assert.equal(summary.closedAt, null);
  assert.equal(summary.closeReason, null);
  assert.equal(team.status, "open");
  assert.equal(team.resultStatus, null);
  assert.equal(team.closedAt, null);
  assert.equal(team.closeReason, null);
  assert.equal(team.memberCount, 2);
  assert.equal(team.capacityWeight, 3);
  assert.deepEqual(summary.leadTokens, { input: 10, output: 5, cached: 2 });
  assert.deepEqual(summary.memberTokens, { input: 300, output: 50, cached: 7 });
  assert.deepEqual(summary.tokens, { input: 310, output: 55, cached: 9 });
  assert.deepEqual(summary.members.map((m) => m.tokens), [
    { input: 100, output: 20, cached: 3 },
    { input: 200, output: 30, cached: 4 },
  ]);
  assert.deepEqual(summary.members[0].actualModel, { provider: "member-p", model: "member-m" });
  assert.deepEqual(summary.members[1].actualModel, { provider: "member-p", model: "member-bound" });
  // 假 tracker 无 usageRaw：known=false，四桶零、计数零，不把未知伪装成已知。
  assert.equal(summary.usage.known, false);
  assert.deepEqual(summary.usage.buckets, { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
  assert.equal(summary.usage.receiptCount, 0);
  assert.equal(summary.usage.knownCount, 0);
  assert.equal(summary.usage.unknownCount, 0);
  assert.equal(summary.usage.legs.lead.known, false);
  assert.equal(summary.usage.legs.members.known, false);
  assert.deepEqual(summary.usage.receipts, []);
  assert.ok(!JSON.stringify(summary).includes("private text"), "不含会话正文");
  // 返回深拷贝：篡改摘要不影响 registry。
  summary.members[0].tokens.input = -1;
  summary.tokens.output = -1;
  summary.usage.receipts.push({ receiptId: "tamper" });
  assert.equal(team.members[0].tokens.input, 100);
  assert.equal(team.tokens.output, 55);
  assert.deepEqual(team.usage.receipts, []);

  // 未被关闭/收尾：之后 finalizeLead 仍能正常完成首次收尾（而非返回已 finalize 摘要）。
  const finalized = registry.finalizeLead("lead-1", { tracker, status: "completed", at: 250 });
  assert.equal(finalized.status, "closed");
  assert.equal(finalized.resultStatus, "completed");
  assert.equal(finalized.closedAt, iso(250));
  assert.deepEqual(finalized.tokens, { input: 310, output: 55, cached: 9 });
  assert.deepEqual(finalized.members.map((m) => m.actualModel), summary.members.map((m) => m.actualModel));
});

test("snapshotTeamUsage：带 usageRaw/receipts 的 tracker 完整汇总 buckets 与计数；无 tracker/抛错时安全归零", () => {
  const registry = new TeamRegistry();
  const team = open(registry, 2);
  start(registry, "child-a");
  start(registry, "child-b");
  end(registry, "child-a", 120);
  end(registry, "child-b", 121);
  const raw = (buckets, { known = true, receiptCount = 1, knownCount = 1, unknownCount = 0, receipts = [] } = {}) => ({
    usage: { input: buckets.uncachedInput, output: buckets.output, cached: buckets.cacheRead },
    usageRaw: { known, buckets, receiptCount, knownCount, unknownCount },
    usageReceipts: receipts,
  });
  const rows = {
    "lead-1": raw({ uncachedInput: 10, cacheRead: 2, cacheWrite: 0, output: 5 }, {
      receiptCount: 2, knownCount: 2, receipts: [{ receiptId: "r-lead-1", sessionId: "lead-1" }, { receiptId: "r-lead-2", sessionId: "lead-1" }],
    }),
    "child-a": raw({ uncachedInput: 100, cacheRead: 3, cacheWrite: 1, output: 20 }, {
      receipts: [{ receiptId: "r-a", sessionId: "child-a" }],
    }),
    "child-b": raw({ uncachedInput: 200, cacheRead: 4, cacheWrite: 0, output: 30 }, {
      known: false, receiptCount: 1, knownCount: 0, unknownCount: 1,
      receipts: [{ receiptId: "r-b", sessionId: "child-b", known: false }],
    }),
  };
  const tracker = { snapshot(id) { return rows[id]; } };
  const summary = registry.snapshotTeamUsage("lead-1", { tracker });
  assert.equal(summary.usage.known, false, "任一未知收据 → 总账 known=false");
  assert.deepEqual(summary.usage.buckets, { uncachedInput: 310, cacheRead: 9, cacheWrite: 1, output: 55 });
  assert.equal(summary.usage.receiptCount, 4);
  assert.equal(summary.usage.knownCount, 3);
  assert.equal(summary.usage.unknownCount, 1);
  assert.equal(summary.usage.legs.lead.known, true);
  assert.equal(summary.usage.legs.lead.receiptCount, 2);
  assert.deepEqual(summary.usage.legs.lead.buckets, { uncachedInput: 10, cacheRead: 2, cacheWrite: 0, output: 5 });
  assert.equal(summary.usage.legs.members.known, false);
  assert.equal(summary.usage.legs.members.receiptCount, 2);
  assert.equal(summary.usage.legs.members.knownCount, 1);
  assert.equal(summary.usage.legs.members.unknownCount, 1);
  assert.deepEqual(summary.usage.legs.members.buckets, { uncachedInput: 300, cacheRead: 7, cacheWrite: 1, output: 50 });
  assert.deepEqual(summary.usage.receipts.map((r) => r.receiptId), ["r-lead-1", "r-lead-2", "r-a", "r-b"]);
  assert.equal(team.status, "open");

  // 无 tracker：安全归零且 known=false，成员 actualModel 置空，不抛错。
  const noTracker = registry.snapshotTeamUsage("lead-1");
  assert.deepEqual(noTracker.tokens, { input: 0, output: 0, cached: 0 });
  assert.deepEqual(noTracker.leadTokens, { input: 0, output: 0, cached: 0 });
  assert.deepEqual(noTracker.memberTokens, { input: 0, output: 0, cached: 0 });
  assert.equal(noTracker.usage.known, false);
  assert.equal(noTracker.usage.legs.lead.known, false);
  assert.equal(noTracker.usage.legs.members.known, false);
  assert.deepEqual(noTracker.members.map((m) => m.actualModel), [null, null]);
  assert.equal(noTracker.status, "open");

  const throwing = { snapshot() { throw new Error("tracker down"); } };
  const failed = registry.snapshotTeamUsage("lead-1", { tracker: throwing });
  assert.deepEqual(failed.tokens, { input: 0, output: 0, cached: 0 });
  assert.equal(failed.usage.known, false);
  assert.equal(team.status, "open");
  assert.throws(() => registry.snapshotTeamUsage("stranger", { tracker }), isCode("team_not_found"));
});
