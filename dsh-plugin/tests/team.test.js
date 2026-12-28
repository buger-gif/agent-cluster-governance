import test from "node:test";
import assert from "node:assert/strict";
import {
  TeamRegistry,
  TeamError,
  hasTeamGovernanceViolations,
  TEAM_GOVERNANCE_VIOLATIONS,
  TEAM_RETENTION_LIMIT,
} from "../lib/team.js";

const FULL = ["subagent", "subagent_fork", "workflow", "cluster_team", "tools.write"];
const okReceipt = (deny) => ({ ok: true, denied: [...deny], verifiedAbsent: [...deny], ignored: [], missing: [] });
const iso = (at) => new Date(at).toISOString();
const open = (registry, teamSize = 2) => registry.registerLead({ leadSessionId: "lead-1", campaignId: "camp-1", nodeId: "node-1", unitId: "u1", teamSize, at: 100 });
const start = (registry, child, extra = {}) => registry.onHostEvent({
  info: { id: child, parentSessionId: extra.parentSessionId ?? "lead-1", provider: "agent-cluster", label: extra.label ?? child },
  phase: "start", parent: { id: "lead-1" }, at: extra.at ?? 110, restrict: extra.restrict ?? (() => okReceipt(FULL)),
});
const end = (registry, child, at = 150) => registry.onHostEvent({
  info: { id: child, parentSessionId: "lead-1", provider: "agent-cluster" }, phase: "end", parent: { id: "lead-1" }, at,
});

test("registerLead：注册、查询、注入上限与输入校验；get 未知抛 team_not_found", () => {
  const registry = new TeamRegistry({ maxTeamSize: 2 });
  const team = open(registry, 2);
  assert.match(team.id, /^team_[0-9a-f-]{36}$/);
  assert.equal(team.status, "open");
  assert.equal(team.openedAt, iso(100));
  assert.equal(team.capacityWeight, 3);
  assert.equal(team.memberCount, 0);
  assert.deepEqual(team.tokens, { input: 0, output: 0, cached: 0 });
  assert.equal(registry.peek("lead-1"), team);
  assert.equal(registry.get("lead-1"), team);
  assert.equal(registry.isManagedSession("lead-1"), true);
  assert.equal(registry.isManagedSession("stranger"), false);
  assert.deepEqual(registry.list(), [team]);
  assert.throws(() => registry.get("stranger"), (error) => error instanceof TeamError && error.code === "team_not_found");
  assert.equal(registry.peek("stranger"), null);
  for (const teamSize of [0, 3, 2.5, "2", null]) {
    assert.throws(
      () => registry.registerLead({ leadSessionId: `bad-${String(teamSize)}`, campaignId: "c", nodeId: "n", unitId: "u", teamSize }),
      (error) => error instanceof TeamError && error.code === "invalid_team_size",
    );
  }
  assert.throws(
    () => registry.registerLead({ leadSessionId: "", campaignId: "c", nodeId: "n", unitId: "u", teamSize: 1 }),
    (error) => error.code === "invalid_team_registration",
  );
  assert.throws(() => open(registry, 1), (error) => error.code === "lead_already_registered");
});

test("onHostEvent start/end：接纳≤N、顺序 label、end 仅标 inactive、未知 parent/child 忽略", () => {
  const registry = new TeamRegistry();
  const team = open(registry, 2);
  const restricted = [];
  const restrict = (id) => { restricted.push(id); return okReceipt(FULL); };
  assert.deepEqual(registry.onHostEvent({ info: { id: "foreign", parentSessionId: "other" }, phase: "start", parent: {}, restrict }), { managed: false });
  assert.deepEqual(registry.onHostEvent({ info: { id: "foreign-end", parentSessionId: "other" }, phase: "end", parent: {}, restrict }), { managed: false });
  const a = start(registry, "child-a", { restrict, label: "调研员", at: 111 });
  assert.equal(a.managed, true);
  assert.equal(a.accepted, true);
  assert.equal(a.cancel, false);
  assert.equal(team.members[0].order, 1);
  assert.equal(team.members[0].governance, "managed");
  assert.equal(team.members[0].label, "调研员");
  assert.equal(team.members[0].activity, "running");
  assert.equal(team.members[0].endedAt, null);
  assert.equal(team.members[0].surface.ok, true);
  assert.deepEqual(team.members[0].surface.denied, FULL);
  assert.equal(registry.isManagedSession("child-a"), true);
  assert.equal(registry.isManagedSession("lead-1"), true);
  const b = start(registry, "child-b", { restrict, at: 112 });
  assert.equal(b.accepted, true);
  assert.equal(team.members[1].order, 2);
  assert.equal(team.members[1].label, "child-b");
  assert.deepEqual(restricted, ["child-a", "child-b"]);
  assert.equal(team.members.length, 2);
  assert.equal(team.memberCount, 2);
  assert.equal(team.capacityWeight, 3);
  const ended = end(registry, "child-a", 200);
  assert.equal(ended.managed, true);
  assert.equal(ended.matched, true);
  assert.equal(team.members[0].activity, "inactive");
  assert.equal(team.members[0].endedAt, iso(200));
  assert.equal(team.members[1].activity, "running");
  const strayEnd = end(registry, "child-nope", 201);
  assert.equal(strayEnd.managed, true);
  assert.equal(strayEnd.matched, false);
  assert.equal(strayEnd.ignored, true);
  assert.equal(strayEnd.violation.code, "member_event_missing", "end 无对应 start：缺事件必须显式成违规，不得静默忽略");
  assert.equal(team.violations.length, 1);
  assert.equal(team.violations[0].subagentId, "child-nope");
  const strayAgain = end(registry, "child-nope", 202);
  assert.equal(strayAgain.violation.code, "member_event_missing");
  assert.equal(team.violations.length, 1, "重复 end 幂等，不重复记违规");
  assert.equal(team.violations.length, 1);
  assert.deepEqual(team.tokens, { input: 0, output: 0, cached: 0 });
});

test("成员上限按 admitted 计数：溢出拒绝、记录 rejected/violation、不调用 restrict；已关闭 lead 拒绝所有新成员", () => {
  const registry = new TeamRegistry();
  const team = open(registry, 1);
  const restricted = [];
  const restrict = (id) => { restricted.push(id); return okReceipt(FULL); };
  assert.equal(start(registry, "child-a", { restrict }).accepted, true);
  end(registry, "child-a", 120);
  // 成员结束后仍占 admitted 名额（上限看 admitted.members.length，不是 running 数）。
  const overflow = start(registry, "child-over", { restrict, at: 130 });
  assert.equal(overflow.managed, true);
  assert.equal(overflow.accepted, false);
  assert.equal(overflow.cancel, true);
  assert.equal(overflow.violation.code, "team_size_exceeded");
  assert.equal(team.members.length, 1);
  assert.equal(team.rejected.length, 1);
  assert.equal(team.rejected[0].subagentId, "child-over");
  assert.equal(team.rejected[0].reason, "team_size_exceeded");
  assert.equal(team.rejected[0].parentSessionId, "lead-1");
  assert.match(team.rejected[0].message, /团队已达上限/);
  assert.equal(registry.isManagedSession("child-over"), false);
  assert.deepEqual(restricted, ["child-a"]);
  assert.deepEqual(team.violations.map((v) => v.code), ["team_size_exceeded"]);
  assert.equal(hasTeamGovernanceViolations(team), true);
  const closed = registry.closeForLead("lead-1", { reason: "cancelled", at: 140 });
  assert.equal(closed.status, "closed");
  assert.equal(closed.resultStatus, "cancelled");
  assert.equal(closed.closeReason, "cancelled");
  assert.equal(closed.closedAt, iso(140));
  const late = start(registry, "child-late", { restrict, at: 150 });
  assert.equal(late.managed, true);
  assert.equal(late.accepted, false);
  assert.equal(late.cancel, true);
  assert.equal(late.violation.code, "lead_closed");
  assert.equal(team.members.length, 1);
  assert.equal(team.rejected.length, 2);
  assert.deepEqual(restricted, ["child-a"]);
  assert.equal(registry.isManagedSession("child-late"), false);
});

test("restrict 失败/抛错/返回 thenable 均记 member_surface_failed 并要求取消；成功回执保留 ignored", () => {
  const registry = new TeamRegistry();
  const team = open(registry, 4);
  const failed = start(registry, "child-fail", { restrict: () => ({ ok: false, denied: FULL, verifiedAbsent: [], ignored: [], missing: ["workflow"], error: "仍有工具可见" }) });
  assert.equal(failed.accepted, false);
  assert.equal(failed.cancel, true);
  assert.equal(failed.violation.code, "member_surface_failed");
  assert.equal(team.members.length, 1);
  assert.equal(team.members[0].surface.ok, false);
  assert.equal(team.members[0].surface.error, "仍有工具可见");
  assert.deepEqual(team.members[0].surface.missing, ["workflow"]);
  assert.equal(registry.isManagedSession("child-fail"), false);
  const thrown = start(registry, "child-throw", { restrict: () => { throw new Error("host down"); } });
  assert.equal(thrown.accepted, false);
  assert.equal(thrown.cancel, true);
  assert.equal(team.members[1].surface.ok, false);
  assert.match(team.members[1].surface.error, /host down/);
  let thenableSettled = false;
  const asyncResult = start(registry, "child-async", { restrict: () => Promise.resolve(okReceipt(FULL)) });
  assert.equal(asyncResult.accepted, false);
  assert.equal(asyncResult.cancel, true);
  assert.equal(team.members[2].surface.ok, false);
  assert.match(team.members[2].surface.error, /synchronous|Promise|同步/);
  const ignored = start(registry, "child-ok", { restrict: () => ({ ok: true, denied: FULL, verifiedAbsent: [...FULL, "ghost"], ignored: ["ghost"] }) });
  assert.equal(ignored.accepted, true);
  assert.deepEqual(team.members[3].surface.ignored, ["ghost"]);
  assert.equal(team.members[3].surface.ok, true);
  assert.deepEqual(team.violations.map((v) => [v.code, v.subagentId]), [
    ["member_surface_failed", "child-fail"],
    ["member_surface_failed", "child-throw"],
    ["member_surface_failed", "child-async"],
  ]);
  assert.equal(team.rejected.length, 0, "裁剪失败的成员记入 members+violations，不进容量 rejected");
  return Promise.resolve().then(() => { assert.equal(thenableSettled, false); });
});

test("finalizeLead：按子会话 snapshot 填成员 usage/actualModel，合计含 lead；纯 JSON 深拷贝、幂等", () => {
  const registry = new TeamRegistry();
  const team = open(registry, 2);
  const restrict = () => okReceipt(FULL);
  start(registry, "child-a", { restrict, at: 101 });
  start(registry, "child-b", { restrict, at: 102 });
  end(registry, "child-a", 103);
  end(registry, "child-b", 104);
  const rows = {
    "lead-1": { usage: { input: 10, output: 5, cached: 2 }, actualModel: { provider: "lead-p", model: "lead-m" }, text: "lead private text", end: { reason: { kind: "completed" } } },
    "child-a": { usage: { input: 100, output: 20, cached: 3 }, actualModel: { provider: "member-p", model: "member-m" }, text: "member-a private text" },
    "child-b": { usage: { input: 200, output: 30, cached: 4 }, actualModel: { provider: "member-p", model: "member-bound" }, text: "member-b private text" },
  };
  const calls = [];
  const tracker = { snapshot(sessionId, baseline) { calls.push([sessionId, baseline]); const row = rows[sessionId] ?? { usage: {}, text: "" }; return { sessionId, ...row, text: row.text }; } };
  const summary = registry.finalizeLead("lead-1", { tracker, status: "completed", at: 250 });
  assert.deepEqual(calls, [["child-a", { seq: 0, end: null }], ["child-b", { seq: 0, end: null }], ["lead-1", { seq: 0, end: null }]]);
  assert.match(summary.id, /^team_[0-9a-f-]{36}$/);
  assert.equal(summary.leadSessionId, "lead-1");
  assert.equal(summary.campaignId, "camp-1");
  assert.equal(summary.nodeId, "node-1");
  assert.equal(summary.unitId, "u1");
  assert.equal(summary.teamSize, 2);
  assert.equal(summary.status, "closed");
  assert.equal(summary.resultStatus, "completed");
  assert.equal(summary.closeReason, "completed");
  assert.equal(summary.openedAt, iso(100));
  assert.equal(summary.closedAt, iso(250));
  assert.equal(summary.capacityWeight, 3);
  assert.equal(summary.memberCount, 2);
  assert.deepEqual(summary.leadTokens, { input: 10, output: 5, cached: 2 });
  assert.deepEqual(summary.memberTokens, { input: 300, output: 50, cached: 7 });
  assert.deepEqual(summary.tokens, { input: 310, output: 55, cached: 9 });
  assert.deepEqual(summary.tokens, { input: 310, output: 55, cached: 9 });
  assert.deepEqual(summary.members.map((m) => m.subagentId), ["child-a", "child-b"]);
  assert.deepEqual(summary.members[0].tokens, { input: 100, output: 20, cached: 3 });
  assert.deepEqual(summary.members[0].actualModel, { provider: "member-p", model: "member-m" });
  assert.deepEqual(summary.members[1].actualModel, { provider: "member-p", model: "member-bound" });
  assert.deepEqual(summary.violations, []);
  assert.deepEqual(summary.recoveries, []);
  assert.ok(!JSON.stringify(summary).includes("private text"));
  assert.equal(registry.peek("lead-1").status, "closed");
  // 返回值是纯 JSON 深拷贝：修改不影响 registry / 后续 finalize。
  summary.members[0].tokens.input = -1;
  summary.violations.push({ code: "tamper" });
  summary.tokens.output = -1;
  const again = registry.finalizeLead("lead-1", { tracker, status: "cancelled", at: 999 });
  assert.deepEqual(again, registry.finalizeLead("lead-1", { tracker, status: "ignored", at: 1000 }));
  assert.equal(again.members[0].tokens.input, 100);
  assert.equal(again.tokens.output, 55);
  assert.deepEqual(again.violations, []);
  assert.equal(again.closedAt, iso(250));
  assert.equal(again.resultStatus, "completed");
  assert.equal(calls.length, 3, "幂等 finalize 不再重复读 tracker");
  assert.deepEqual(JSON.parse(JSON.stringify(again)), again);
});

test("finalizeLead：容量溢出/member_surface_failed 不改写 lead 结果，违规仅作审计保留与 tokens 记账", () => {
  const registry = new TeamRegistry();
  const team = open(registry, 1);
  start(registry, "child-a");
  end(registry, "child-a", 110);
  const overflow = start(registry, "child-b", { at: 120 });
  assert.equal(overflow.cancel, true);
  const tracker = { snapshot(id) { return { usage: id === "lead-1" ? { input: 3, output: 4, cached: 1 } : { input: 9, output: 8, cached: 2 } }; } };
  const overflowSummary = registry.finalizeLead("lead-1", { tracker, status: "completed", at: 300 });
  assert.equal(team.status, "closed");
  assert.equal(overflowSummary.status, "closed");
  assert.equal(overflowSummary.resultStatus, "completed", "违规仅作审计，不改写结果状态");
  assert.equal(overflowSummary.closeReason, "completed", "closeReason 按本轮实际结算状态记录");
  assert.equal(overflowSummary.violations[0].code, "team_size_exceeded", "违规仍展示于 summary 供审计");
  assert.deepEqual(overflowSummary.tokens, { input: 12, output: 12, cached: 3 });
  assert.equal(hasTeamGovernanceViolations(team), true);
  assert.deepEqual(TEAM_GOVERNANCE_VIOLATIONS, ["team_size_exceeded", "member_surface_failed", "lead_closed", "member_id_missing", "member_event_missing", "member_roster_unavailable", "member_forbidden_tool"]);
  // 只有 member_surface_failed 而无溢出，也按传入 status 结算，违规仅审计保留。
  const registry2 = new TeamRegistry();
  open(registry2, 2);
  const bad = start(registry2, "child-bad", { restrict: () => ({ ok: false, error: "noop" }) });
  assert.equal(bad.cancel, true);
  const surfaceSummary = registry2.finalizeLead("lead-1", { tracker, status: "cancelled", at: 400 });
  assert.equal(surfaceSummary.resultStatus, "cancelled");
  assert.equal(surfaceSummary.closeReason, "cancelled");
  assert.deepEqual(surfaceSummary.violations.map((v) => v.code), ["member_surface_failed"]);
  assert.equal(hasTeamGovernanceViolations({ violations: [{ code: "unexpected_future_code" }] }), true, "未知违规计入审计记录");
  assert.equal(hasTeamGovernanceViolations({ violations: [] }), false);
  assert.equal(hasTeamGovernanceViolations({}), false);
});

test("W68 D1：guarded 回执保留在 member.surface 与 summary，与 verifiedAbsent 分开留证", () => {
  const registry = new TeamRegistry();
  const team = open(registry, 1);
  const receipt = {
    ok: true,
    denied: FULL.filter((name) => name !== "subagent"),
    verifiedAbsent: FULL.filter((name) => name !== "subagent"),
    guarded: ["subagent"],
    ignored: ["subagent"],
    missing: [],
  };
  const started = start(registry, "child-a", { restrict: () => receipt });
  assert.equal(started.accepted, true);
  assert.deepEqual(team.members[0].surface.guarded, ["subagent"]);
  assert.deepEqual(team.members[0].surface.verifiedAbsent, receipt.verifiedAbsent);
  const summary = registry.closeForLead("lead-1", { reason: "completed", at: 200 });
  assert.deepEqual(summary.members[0].surface.guarded, ["subagent"]);
  assert.deepEqual(summary.members[0].surface.ignored, ["subagent"]);
});

test("closeForLead：幂等、结果失败/取消、仅回收未结束成员并透传元数据；finalize 不重复回收", async () => {
  const cancelled = [];
  const registry = new TeamRegistry({
    cancelMember: async (subagentId, meta) => {
      assert.equal(meta.leadSessionId, "lead-1");
      assert.equal(meta.reason, "aborted");
      assert.equal(typeof meta.at, "string");
      cancelled.push(subagentId);
      return { via: "test", subagentId };
    },
  });
  const team = open(registry, 3);
  assert.equal(registry.closeForLead("unknown", { reason: "x" }), null);
  start(registry, "child-a", { at: 1 });
  start(registry, "child-b", { at: 2 });
  start(registry, "child-c", { at: 3 });
  end(registry, "child-b", 4);
  const first = registry.closeForLead("lead-1", { reason: "aborted", at: 500 });
  assert.equal(team.status, "closed");
  assert.equal(first.status, "closed");
  assert.equal(first.resultStatus, "aborted");
  assert.equal(first.closeReason, "aborted");
  assert.equal(first.closedAt, iso(500));
  assert.deepEqual(cancelled, ["child-a", "child-c"], "同步触发，不回收 inactive 成员");
  assert.deepEqual(first.recoveries.map((r) => [r.subagentId, r.status]), [["child-a", "requested"], ["child-c", "requested"]]);
  await Promise.resolve();
  await Promise.resolve();
  const second = registry.closeForLead("lead-1", { reason: "second-ignored", at: 999 });
  assert.equal(second.closeReason, "aborted");
  assert.equal(second.closedAt, iso(500));
  assert.deepEqual(first.recoveries.map((r) => r.status), ["requested", "requested"], "首次返回时异步回收尚在途");
  assert.deepEqual(second.recoveries.map((r) => [r.subagentId, r.status]), [["child-a", "completed"], ["child-c", "completed"]]);
  assert.deepEqual(cancelled, ["child-a", "child-c"]);
  end(registry, "child-a", 600);
  end(registry, "child-c", 601);
  // 已在 close 时请求过回收；finalize 仍会 snapshots 并标 closed，但不重复调用回收。
  const tracker = { snapshot(id) { return { usage: { input: id === "lead-1" ? 1 : 2, output: 1, cached: 0 } }; } };
  const summary = registry.finalizeLead("lead-1", { tracker, status: "cancelled", at: 700 });
  assert.equal(summary.resultStatus, "cancelled");
  assert.equal(summary.closeReason, "aborted");
  assert.equal(summary.closedAt, iso(500));
  assert.deepEqual(summary.tokens, { input: 7, output: 4, cached: 0 });
  assert.deepEqual(cancelled, ["child-a", "child-c"]);
  assert.deepEqual(summary.recoveries.map((r) => r.status), ["completed", "completed"]);
  assert.equal(registry.isManagedSession("child-a"), true, "已结束成员仍属受管会话");
  assert.equal(registry.isManagedSession("child-b"), true);
});

test("finalizeLead 正常结束时也会尽力回收残留 running 成员；同步抛出的 cancelMember 记 failed 且不反噬", async () => {
  const calls = [];
  const registry = new TeamRegistry({
    cancelMember(subagentId) {
      calls.push(subagentId);
      if (subagentId === "child-boom") throw new Error("cancel exploded");
      return Promise.reject(new Error("cancel rejected"));
    },
  });
  const team = open(registry, 2);
  start(registry, "child-boom", { at: 1 });
  start(registry, "child-reject", { at: 2 });
  end(registry, "child-boom", 3);
  const tracker = { snapshot() { return { usage: { input: 1, output: 1, cached: 0 } }; } };
  const summary = registry.finalizeLead("lead-1", { tracker, status: "completed", at: 800 });
  assert.equal(summary.resultStatus, "completed");
  assert.equal(team.status, "closed");
  assert.equal(team.closeReason, "completed");
  assert.deepEqual(calls, ["child-reject"], "inactive 成员不回收");
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(summary.recoveries.map((r) => [r.subagentId, r.status]), [["child-reject", "requested"]]);
  assert.deepEqual(team.recoveries.map((r) => [r.subagentId, r.status]), [["child-reject", "failed"]]);
  assert.match(team.recoveries[0].error, /cancel rejected/);
  // 同步抛错路径
  const registry2 = new TeamRegistry({ cancelMember() { throw new Error("sync boom"); } });
  open(registry2, 1);
  start(registry2, "child-sync", { at: 1 });
  const closed = registry2.closeForLead("lead-1", { reason: "timeout", at: 900 });
  assert.equal(closed.closeReason, "timeout");
  assert.deepEqual(closed.recoveries.map((r) => [r.status, /sync boom/.test(r.error)]), [["failed", true]]);
});

test("W68 runtime-shaped：info 无 parentSessionId 时按 header/catalog 映射归属，多个 lead 并发不串", () => {
  const registry = new TeamRegistry();
  const leadA = registry.registerLead({ leadSessionId: "lead-a", campaignId: "c", nodeId: "n-a", unitId: "u-a", teamSize: 2, at: 1 });
  const leadB = registry.registerLead({ leadSessionId: "lead-b", campaignId: "c", nodeId: "n-b", unitId: "u-b", teamSize: 2, at: 1 });
  assert.equal(registry.rememberChildParent("child-a", "lead-a"), true);
  assert.equal(registry.rememberChildParent("child-a", "lead-b"), false, "同一 child 不得改绑到另一个 lead");
  assert.equal(registry.rememberChildParent("child-b", "lead-b"), true);
  assert.equal(registry.parentForChild("child-a"), "lead-a");
  const restrictA = [];
  const restrictB = [];
  const a = registry.onHostEvent({
    info: { runId: "run-a", provider: "agent-cluster", id: "child-a", local: true },
    phase: "start", at: 10, restrict: (id) => { restrictA.push(id); return okReceipt(FULL); },
  });
  const b = registry.onHostEvent({
    info: { runId: "run-b", provider: "agent-cluster", id: "child-b", local: true },
    phase: "start", at: 11, restrict: (id) => { restrictB.push(id); return okReceipt(FULL); },
  });
  assert.deepEqual([a.managed, a.accepted, a.cancel, a.surface.ok], [true, true, false, true]);
  assert.deepEqual([b.managed, b.accepted, b.cancel, b.surface.ok], [true, true, false, true]);
  assert.deepEqual(restrictA, ["child-a"]);
  assert.deepEqual(restrictB, ["child-b"]);
  assert.equal(leadA.members[0].subagentId, "child-a");
  assert.equal(leadB.members[0].subagentId, "child-b");
  assert.equal(leadA.members.some((m) => m.subagentId === "child-b"), false);
  assert.equal(leadB.members.some((m) => m.subagentId === "child-a"), false);
  // 真实宿主 start 早于父会话 catalog：无映射时先返回 pending，不误归属、不跳过后续 restrict。
  const pending = registry.onHostEvent({
    info: { runId: "run-late", provider: "agent-cluster", id: "child-late", local: true },
    phase: "start", at: 12, restrict: () => okReceipt(FULL),
  });
  assert.deepEqual(pending, { managed: false, pending: true });
  assert.equal(leadA.members.length, 1);
  assert.equal(leadB.members.length, 1);
  assert.equal(registry.rememberChildParent("child-late", "lead-b"), true);
  const late = registry.onHostEvent({
    info: { runId: "run-late", provider: "agent-cluster", id: "child-late", local: true },
    phase: "start", at: 13, restrict: () => okReceipt(FULL),
  });
  assert.deepEqual([late.managed, late.accepted, late.cancel], [true, true, false]);
  assert.equal(leadB.members.length, 2);
  const ended = registry.onHostEvent({
    info: { runId: "run-a", provider: "agent-cluster", id: "child-a", local: true, stopReason: "completed" },
    phase: "end", at: 20,
  });
  assert.deepEqual(ended, { managed: true, matched: true, subagentId: "child-a", activity: "inactive" });
  assert.equal(leadA.members[0].activity, "inactive");
  assert.equal(leadB.members[0].activity, "running");
  assert.equal(registry.parentForChild("child-a"), null, "end 后清理 child→parent 缓存");
  // finalize 清理本 lead 的剩余映射，不影响另一个 lead。
  const tracker = { snapshot() { return { usage: { input: 1, output: 1, cached: 0 } }; } };
  registry.finalizeLead("lead-b", { tracker, status: "completed", at: 30 });
  assert.equal(registry.parentForChild("child-b"), null);
  assert.equal(registry.parentForChild("child-late"), null);
  assert.equal(registry.rememberChildParent("child-a2", "lead-a"), true);
  assert.equal(registry.parentForChild("child-a2"), "lead-a", "另一个 lead 的映射不受影响");
  registry.clearChildParents();
  assert.equal(registry.parentForChild("child-a2"), null);
});

test("W69 P2-6：TeamRegistry 有界淘汰已 finalize 团队，活跃团队与成员归属不误删", () => {
  const registry = new TeamRegistry({ maxTeamSize: 8 });
  registry.registerLead({ leadSessionId: "lead-active", campaignId: "camp", nodeId: "node-active", unitId: "u-active", teamSize: 1, at: 1 });
  assert.equal(start(registry, "member-active", { parentSessionId: "lead-active" }).accepted, true);
  assert.equal(registry.rememberChildParent("member-active", "lead-active"), true);
  const tracker = { snapshot() { return { usage: { input: 1, output: 1, cached: 0 } }; } };
  const total = TEAM_RETENTION_LIMIT + 10;
  for (let i = 0; i < total; i++) {
    const lead = `lead-${i}`;
    registry.registerLead({ leadSessionId: lead, campaignId: "camp", nodeId: `node-${i}`, unitId: `u-${i}`, teamSize: 1, at: i + 10 });
    assert.equal(start(registry, `member-${i}`, { parentSessionId: lead }).accepted, true);
    const summary = registry.finalizeLead(lead, { tracker, status: "completed", at: i + 100 });
    assert.equal(summary.status, "closed");
    // finalize 后晚到的 child→parent 映射，在团队被淘汰时必须一并清掉。
    assert.equal(registry.rememberChildParent(`late-${i}`, lead), true);
  }
  assert.equal(registry.list().length, TEAM_RETENTION_LIMIT, "注册表团队数有界");
  assert.ok(registry.memberToLead.size <= TEAM_RETENTION_LIMIT, "成员映射随团队淘汰有界");
  assert.ok(registry.peek("lead-active"), "最早注册但仍活跃的团队不得淘汰");
  assert.equal(registry.isManagedSession("lead-active"), true);
  assert.equal(registry.isManagedSession("member-active"), true);
  assert.equal(registry.parentForChild("member-active"), "lead-active");
  // 最早 finalize 的团队已被淘汰：团队记录、成员映射、父子缓存均清理。
  assert.equal(registry.peek("lead-0"), null);
  assert.equal(registry.isManagedSession("lead-0"), false);
  assert.equal(registry.isManagedSession("member-0"), false);
  assert.equal(registry.memberToLead.has("member-0"), false);
  assert.equal(registry.parentForChild("late-0"), null);
  // 最新的已 finalize 团队仍在，幂等 finalize 仍返回摘要。
  const last = `lead-${total - 1}`;
  assert.ok(registry.peek(last));
  assert.equal(registry.isManagedSession(`member-${total - 1}`), true);
  assert.equal(registry.parentForChild(`late-${total - 1}`), last);
  const again = registry.finalizeLead(last, { tracker, status: "completed", at: 999 });
  assert.equal(again.status, "closed");
  assert.equal(again.members.length, 1);
  // 活跃团队仍可正常收尾（未被淘汰对象）。
  const activeSummary = registry.finalizeLead("lead-active", { tracker, status: "completed", at: 1000 });
  assert.equal(activeSummary.members.length, 1);
  assert.equal(registry.isManagedSession("member-active"), true);
  registry.clearChildParents();
});

test("W69 P2-6：已关闭未 finalize 的团队不被淘汰，仍可收尾并保留成员归属", () => {
  const registry = new TeamRegistry({ maxTeamSize: 2 });
  registry.registerLead({ leadSessionId: "lead-pending", campaignId: "camp", nodeId: "node-pending", unitId: "u-pending", teamSize: 1, at: 1 });
  assert.equal(start(registry, "member-pending", { parentSessionId: "lead-pending" }).accepted, true);
  const closed = registry.closeForLead("lead-pending", { reason: "timeout", at: 2 });
  assert.equal(closed.status, "closed");
  assert.equal(closed.resultStatus, "timeout");
  const tracker = { snapshot() { return { usage: { input: 1, output: 1, cached: 0 } }; } };
  for (let i = 0; i < TEAM_RETENTION_LIMIT + 5; i++) {
    const lead = `final-${i}`;
    registry.registerLead({ leadSessionId: lead, campaignId: "camp", nodeId: `node-${i}`, unitId: `u-${i}`, teamSize: 1, at: i + 10 });
    assert.equal(start(registry, `fm-${i}`, { parentSessionId: lead }).accepted, true);
    registry.finalizeLead(lead, { tracker, status: "completed", at: i + 20 });
  }
  assert.equal(registry.list().length, TEAM_RETENTION_LIMIT, "关闭未收尾的团队占位但不被淘汰");
  assert.ok(registry.peek("lead-pending"), "closed 但未 finalize 的团队不得被淘汰");
  assert.equal(registry.isManagedSession("member-pending"), true);
  assert.equal(registry.peek("final-0"), null, "最早的已 finalize 团队让位");
  const summary = registry.finalizeLead("lead-pending", { tracker, status: "cancelled", at: 5000 });
  assert.ok(summary, "closed 未 finalize 团队仍可完成收尾");
  assert.equal(summary.status, "closed");
  assert.equal(summary.resultStatus, "cancelled");
  assert.equal(summary.members.length, 1);
  assert.equal(registry.isManagedSession("member-pending"), true);
  registry.clearChildParents();
});
