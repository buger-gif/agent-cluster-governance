// W68 D3：probe_w68_team.mjs 的 session header 读取必须兼容 DSH 0.2.1-rc.5 的 v4 顶层字段，
// 同时保留旧 v3 header.data.* 形状。用合成 session 记录跑探针的纯自检逻辑（不依赖真机/凭据）。
import test from "node:test";
import assert from "node:assert/strict";
import { normalizeSessionHeader, evaluateSubagentSessions } from "../scripts/probe_w68_session.mjs";

test("W68 D3：normalizeSessionHeader 读取 v4 顶层 id/parentSession/delegationDepth，并保留 v3 header.data 兼容", () => {
  const v4 = {
    type: "session",
    version: 4,
    id: "child-1",
    parentSession: "lead-1",
    delegationDepth: 1,
    createdAt: "2026-12-18T08:00:00.000Z",
  };
  assert.deepEqual(normalizeSessionHeader(v4), {
    version: 4,
    id: "child-1",
    parentSession: "lead-1",
    delegationDepth: 1,
    createdAt: "2026-12-18T08:00:00.000Z",
  });
  const v3 = { type: "session", data: { id: "child-2", parentSession: "lead-1", delegationDepth: 1 } };
  assert.deepEqual(normalizeSessionHeader(v3), { id: "child-2", parentSession: "lead-1", delegationDepth: 1 });
  // 顶层字段优先于 data；没有 session header 时返回 null（调用方回退到目录名）。
  assert.deepEqual(normalizeSessionHeader({ type: "session", data: { id: "old" }, id: "new" }), { id: "new" });
  assert.equal(normalizeSessionHeader(undefined), null);
  assert.equal(normalizeSessionHeader({ type: "assistant/message", data: {} }), null);
});

test("W68 D3：v4 顶层 header 的 1 lead + 2 child 合成记录使 6 项探针自检全部通过（旧 v3 子会话仍可识别）", () => {
  const sessions = new Map([
    ["lead-1", {
      header: normalizeSessionHeader({ type: "session", version: 4, id: "lead-1", delegationDepth: 0 }),
      events: [
        { type: "subagent/catalog", data: { childId: "child-1" } },
        { type: "subagent/catalog", data: { childId: "child-2" } },
      ],
    }],
    ["child-1", {
      header: normalizeSessionHeader({ type: "session", version: 4, id: "child-1", parentSession: "lead-1", delegationDepth: 1 }),
      events: [{ type: "assistant/message", data: { message: { usage: { inputTokens: 11, outputTokens: 3 } } } }],
    }],
    ["child-2", {
      // 旧 v3 嵌套形状仍兼容。
      header: normalizeSessionHeader({ type: "session", data: { id: "child-2", parentSession: "lead-1", delegationDepth: 1 } }),
      events: [{ type: "assistant/message", data: { message: { usage: { inputTokens: 7, outputTokens: 2 } } } }],
    }],
  ]);
  const facts = evaluateSubagentSessions(sessions, { hostTurnCompleted: true });
  assert.deepEqual(facts.checks, {
    host_turn_completed: true,
    member_sessions_persisted: true,
    parent_catalog_records_children: true,
    child_headers_match_parent_catalog: true,
    member_usage_present: true,
    member_usage_has_input_output_tokens: true,
  });
  assert.equal(facts.childSessions.length, 2);
  assert.deepEqual(facts.childSessions.map((c) => [c.sessionId, c.parentSessionId, c.delegationDepth]), [
    ["child-1", "lead-1", 1],
    ["child-2", "lead-1", 1],
  ]);
  // 旧实现只读 header.data.*：v4 顶层 header 会被当成无父会话，正是 4 项假阴性的根因。
  assert.equal({ type: "session", id: "child-1", parentSession: "lead-1" }.data, undefined);
  // 未完成 host turn 或成员缺 usage 时自检仍会失败（不是无条件通过）。
  assert.equal(evaluateSubagentSessions(sessions, { hostTurnCompleted: false }).checks.host_turn_completed, false);
  const noUsage = new Map([...sessions].filter(([id]) => id !== "child-2"));
  assert.equal(evaluateSubagentSessions(noUsage, { hostTurnCompleted: true }).checks.member_usage_present, false);
});
