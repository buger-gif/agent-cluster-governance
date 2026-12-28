/**
 * W50 回归：runner.steerNode 优先走 agents.get(sessionId).steer（下一步直达），
 * 只有宿主没有 agents.steer 时才退回 sessionController.prompt({mode:"steer"})。
 *
 * 旧实现只走 sessionController.prompt，在真实宿主上抛
 * "Cannot read properties of undefined (reading 'throwIfAborted')"，
 * 导致约束投递全部 failed（u2/u3 收不到新约束）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { NodeRunner } from "../lib/runner.js";

function makeRunner({ agents, prompt } = {}) {
  const ctx = {
    get: (name) => {
      if (name === "agents") return agents;
      if (name === "sessionController") return prompt ? { prompt } : undefined;
      return undefined;
    },
  };
  const runner = new NodeRunner(ctx, { config: { nodeTimeoutMs: 10_000 }, logger: () => {} });
  runner.start();
  return runner;
}

test("steerNode: 有 agents.steer 时走 steer，返回 steered", async () => {
  const calls = [];
  const runner = makeRunner({
    agents: { get: (id) => (id === "s1" ? { status: "active", steer: async (msg) => { calls.push(msg); return { accepted: true }; } } : null) },
  });
  try {
    const out = await runner.steerNode("s1", "先读 README");
    assert.equal(out.ok === false, false);
    assert.equal(out.delivery, "steered");
    assert.equal(out.via, "agents.steer");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].content[0].text, "先读 README");
    assert.ok(calls[0].id);
  } finally {
    await runner.dispose();
  }
});

test("steerNode: 无 agents.steer 退回 sessionController.prompt 并标记 via", async () => {
  const calls = [];
  const runner = makeRunner({
    prompt: async (req) => { calls.push(req); return { accepted: true, delivery: "steered" }; },
  });
  try {
    const out = await runner.steerNode("s1", "hello");
    assert.equal(out.delivery, "steered");
    assert.equal(out.via, "sessionController.prompt");
    assert.equal(calls[0].mode, "steer");
  } finally {
    await runner.dispose();
  }
});

test("steerNode: 两条通道都不可用时 failed，不抛错", async () => {
  const runner = makeRunner({});
  try {
    const out = await runner.steerNode("s1", "hello");
    assert.equal(out.delivery, "failed");
    assert.equal(out.accepted, false);
  } finally {
    await runner.dispose();
  }
});
