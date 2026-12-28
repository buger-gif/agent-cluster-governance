/**
 * autonomy / policy fail-closed 回归（W36b）：
 * 未知 autonomy 一律不得静默当 auto——策略层计划期报错，运行时按 strict 处理。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { effectiveAutonomy } from "../lib/engine.js";
import { preflightRequest } from "../lib/planner.js";

const BASE = {
  objective: "只读检查",
  workspace: { path: "/tmp/ac-autonomy" },
  singleInterface: { sessionId: "sess-test" },
  units: [{ title: "a", prompt: "b" }],
};

test("effectiveAutonomy: 未设置按 auto，合法值原样，未知值按 strict", () => {
  assert.equal(effectiveAutonomy({}), "auto");
  assert.equal(effectiveAutonomy({ policy: { autonomy: "guided" } }), "guided");
  assert.equal(effectiveAutonomy({ autonomy: "strict" }), "strict");
  // 显式值优先于 policy
  assert.equal(effectiveAutonomy({ autonomy: "guided", policy: { autonomy: "strict" } }), "guided");
  // 未知值不得回退 auto：按最保守的 strict
  assert.equal(effectiveAutonomy({ policy: { autonomy: "manual" } }), "strict");
  assert.equal(effectiveAutonomy({ autonomy: "Auto" }), "strict");
});

test("policy.autonomy 非法：计划期报错（blocked），不是静默回退 auto", () => {
  const result = preflightRequest({ ...BASE, policy: { autonomy: "manual" } });
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((text) => /policy:.*autonomy/.test(text) && /manual/.test(text)),
    `errors=${JSON.stringify(result.errors)}`,
  );
});

test("config policy.autonomy 非法：同样报错，不影响请求字段判定", () => {
  const result = preflightRequest({ ...BASE }, { policy: { autonomy: "manual" } });
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((text) => /config policy:.*autonomy/.test(text)),
    `errors=${JSON.stringify(result.errors)}`,
  );
});
