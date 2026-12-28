/**
 * peer-wake.test.js — 目标负责人不在运行态时，peer 消息通过宿主 sessionController.prompt(queue) 唤醒。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ClusterEngine } from "../lib/engine.js";

function stubEngine({ controller = null } = {}) {
  const prompts = [];
  const engine = {
    prompts,
    logger: () => {},
    isProjectOwnerStoodDown: () => false,
    ctx: {
      get(name) {
        if (name === "agents") return { get: () => null };
        if (name === "sessionController") {
          if (!controller) return null;
          return {
            async prompt(request) {
              prompts.push(request);
              return controller(request);
            },
          };
        }
        return null;
      },
    },
  };
  return Object.assign(Object.create(ClusterEngine.prototype), engine);
}

test("peer wake：目标会话不在运行态时，steerSession(wakeIfInactive) 用 prompt(queue) 唤醒", async () => {
  const engine = stubEngine({ controller: async () => ({ accepted: true }) });
  const result = await ClusterEngine.prototype.steerSession.call(engine, "sess-owner", {
    text: "peer hello", source: { kind: "plugin-peer-send" }, wakeIfInactive: true,
  });
  assert.equal(result.delivered, true);
  assert.equal(result.via, "sessionController.queue");
  assert.equal(engine.prompts.length, 1);
  assert.equal(engine.prompts[0].sessionId, "sess-owner");
  assert.equal(engine.prompts[0].mode, "queue");
  assert.deepEqual(engine.prompts[0].content, [{ type: "text", text: "peer hello" }]);
  assert.equal(typeof engine.prompts[0].requestId, "string");
  assert.ok(engine.prompts[0].requestId.length > 0, "requestId 必须非空");
});

test("peer wake 不改变普通投递语义：未显式要求唤醒时仍返回 no_agent 且不调用 prompt", async () => {
  const engine = stubEngine({ controller: async () => ({ accepted: true }) });
  for (const opts of [{}, { wakeIfInactive: false }]) {
    const result = await ClusterEngine.prototype.steerSession.call(engine, "sess-owner", {
      text: "duty hello", source: { kind: "plugin-duty" }, ...opts,
    });
    assert.equal(result.delivered, false);
    assert.equal(result.reason, "no_agent");
  }
  assert.equal(engine.prompts.length, 0);
});

test("peer wake：prompt 不可用仍返回 no_agent；prompt 抛错返回 wake_failed", async () => {
  const noController = stubEngine();
  const missing = await ClusterEngine.prototype.steerSession.call(noController, "sess-owner", {
    text: "x", source: { kind: "plugin-peer-send" }, wakeIfInactive: true,
  });
  assert.equal(missing.delivered, false);
  assert.equal(missing.reason, "no_agent");

  const throwing = stubEngine({ controller: async () => { throw new Error("host prompt unavailable"); } });
  const failed = await ClusterEngine.prototype.steerSession.call(throwing, "sess-owner", {
    text: "x", source: { kind: "plugin-peer-send" }, wakeIfInactive: true,
  });
  assert.equal(failed.delivered, false);
  assert.equal(failed.reason, "wake_failed");
  assert.match(failed.error, /host prompt unavailable/);
});

test("peer wake：宿主 prompt 返回 {ok:false,error} 视为拒绝（wake_rejected），不误记 delivered", async () => {
  const engine = stubEngine({ controller: async () => ({ ok: false, error: "queue unavailable" }) });
  const result = await ClusterEngine.prototype.steerSession.call(engine, "sess-owner", {
    text: "idle owner nudge", source: { kind: "plugin-owner-stall-nudge" }, wakeIfInactive: true,
  });
  assert.equal(result.delivered, false);
  assert.equal(result.reason, "wake_rejected");
  assert.match(result.error, /queue unavailable/);
  assert.equal(engine.prompts.length, 1, "仍调用宿主 prompt，只按失败返回");
});
