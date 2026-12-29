import assert from "node:assert/strict";
import test from "node:test";
import {
  PUBLIC_TOOL_KEEPALIVE_STATE_KEY,
  attachPublicToolKeepalive,
  flushPublicToolKeepaliveNow,
} from "../lib/public-tool-keepalive.js";

const TOOL_NAMES = ["cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send"];

const DELEGATE_UNAVAILABLE = {
  ok: false,
  code: "TOOL_DELEGATE_UNAVAILABLE",
  status: 503,
  error: "工具正在切换实例，请稍后重试。",
};

/** 构造 5 个公开工具的样例定义，用 label 区分每一代的实现。 */
function makeDefinitions(label) {
  return TOOL_NAMES.map((name) => ({
    name,
    description: `${label}:${name}`,
    parameters: { type: "object", additionalProperties: true, properties: {} },
    output: {
      schema: { type: "object", properties: { ok: { type: "boolean" }, text: { type: "string" } } },
      render: (args, value) => [{ type: "text", text: `${label}:${name}:${value?.text ?? ""}` }],
    },
    execute: async (args, exec) => ({ ok: true, label, name, args, exec }),
  }));
}

/**
 * 假宿主：记录 register 定义与注销次数，注入假 timer 手动推进。
 * clearTimer 只做标记，不销毁回调，方便验证已被取消的旧回调不会误触发注销。
 */
function createHost({ graceMs = 30000 } = {}) {
  const hostKey = {};
  const timers = [];
  const registrations = [];
  let registerCalls = 0;
  let disposeCalls = 0;
  let timerSeq = 0;

  const setTimer = (fn, ms) => {
    const handle = {
      id: ++timerSeq,
      fn,
      ms,
      unrefed: false,
      cleared: false,
      unref() {
        this.unrefed = true;
      },
    };
    timers.push(handle);
    return handle;
  };
  const clearTimer = (handle) => {
    if (handle && typeof handle === "object") handle.cleared = true;
  };
  const register = (definition) => {
    registerCalls += 1;
    const record = { definition, disposeCalls: 0 };
    registrations.push(record);
    return () => {
      disposeCalls += 1;
      record.disposeCalls += 1;
    };
  };
  const attach = (label, overrides = {}) =>
    attachPublicToolKeepalive({
      hostKey,
      createDefinitions: () => makeDefinitions(label),
      register,
      graceMs,
      setTimer,
      clearTimer,
      logger: () => {},
      ...overrides,
    });

  return {
    hostKey,
    timers,
    registrations,
    setTimer,
    clearTimer,
    register,
    attach,
    get registerCalls() {
      return registerCalls;
    },
    get disposeCalls() {
      return disposeCalls;
    },
    latestTimer() {
      return timers[timers.length - 1];
    },
    tools() {
      const byName = new Map();
      for (const record of registrations) byName.set(record.definition.name, record.definition);
      return byName;
    },
  };
}

test("首次 attach 注册 5 个工具；HMR 接管不重复注册、不提前注销，旧代理读到新 delegate", async () => {
  const host = createHost();
  const gen1 = host.attach("gen1");
  assert.equal(gen1.generation, 1);
  assert.equal(host.registerCalls, 5);
  assert.deepEqual(
    host.registrations.map((record) => record.definition.name),
    TOOL_NAMES,
  );

  const proxies = host.tools();
  const exec = { agent: { sessionId: "owner-session-1" } };
  for (const name of TOOL_NAMES) {
    const result = await proxies.get(name).execute({ call: name }, exec);
    assert.equal(result.label, "gen1");
    assert.equal(result.name, name);
    assert.equal(result.args.call, name);
    assert.equal(result.exec.agent.sessionId, "owner-session-1");
  }
  assert.deepEqual(
    proxies.get("cluster_task").output.render({}, { ok: true, text: "gen1-result" }),
    [{ type: "text", text: "gen1:cluster_task:gen1-result" }],
  );

  // 第 1 代 dispose：进入宽限期，尚未真实注销。
  gen1.dispose();
  assert.equal(host.timers.length, 1);
  const timer1 = host.timers[0];
  assert.equal(timer1.cleared, false);
  assert.equal(timer1.unrefed, true, "timer 句柄支持 unref 时必须调用");
  assert.equal(timer1.ms, 30000);
  assert.equal(host.disposeCalls, 0);

  // 宽限期内（timer 尚未触发）execute 仍走最后一代 delegate。
  const duringGrace = await proxies.get("cluster_task").execute({ phase: "grace" }, {});
  assert.equal(duringGrace.label, "gen1");

  // 第 2 代 attach 接管（模拟 HMR 新实例）。
  const gen2 = host.attach("gen2");
  assert.equal(gen2.generation, 2);
  assert.equal(timer1.cleared, true, "接管必须取消 pending 的注销 timer");
  assert.equal(host.registerCalls, 5, "接管不得重复向宿主 register");
  assert.equal(host.disposeCalls, 0, "取消宽限期后不得真实注销");
  assert.equal(host.registrations.length, 5);

  // 关键：旧代理闭包不能捕获旧 Map，必须读到第 2 代 delegate。
  for (const name of TOOL_NAMES) {
    const result = await proxies.get(name).execute({ phase: "gen2" }, {});
    assert.equal(result.label, "gen2", `${name} execute 未切到第 2 代`);
  }
  assert.deepEqual(
    proxies.get("cluster_task").output.render({}, { text: "x" }),
    [{ type: "text", text: "gen2:cluster_task:x" }],
  );

  // 即使人为触发已被取消的旧 timer 回调，也不得注销。
  timer1.fn();
  assert.equal(host.disposeCalls, 0);
  assert.equal(host.registrations.length, 5);
  assert.ok(host.hostKey[PUBLIC_TOOL_KEEPALIVE_STATE_KEY], "state 应仍挂在 hostKey 上");
});

test("宽限期无人接管：触发 timer 后真实 dispose 各 1 次并清理记录；再次 attach 重新注册", async () => {
  const host = createHost();
  const gen1 = host.attach("gen1");
  assert.equal(host.registerCalls, 5);
  const proxies = host.tools();

  gen1.dispose();
  const timer = host.latestTimer();
  assert.equal(timer.cleared, false);
  timer.fn();

  assert.equal(host.disposeCalls, 5);
  for (const record of host.registrations) assert.equal(record.disposeCalls, 1);
  assert.equal(host.hostKey[PUBLIC_TOOL_KEEPALIVE_STATE_KEY], undefined, "hostKey 上记录已清理");

  // 幂等：同一 timer 回调再次触发不重复注销。
  timer.fn();
  assert.equal(host.disposeCalls, 5);

  // 真实注销后旧代理不再有 delegate，走结构化失败而不是抛错。
  assert.deepEqual(await proxies.get("cluster_task").execute({}, {}), DELEGATE_UNAVAILABLE);

  // 真正注销后再 attach（同一 hostKey 上第 2 次 attach）：能重新真实注册 5 个工具。
  const gen2 = host.attach("gen2");
  assert.equal(gen2.generation, 2);
  assert.equal(host.registerCalls, 10);
  assert.equal(host.disposeCalls, 5);
  const afterReattach = host.tools();
  const result = await afterReattach.get("cluster_task").execute({}, {});
  assert.equal(result.label, "gen2");
  assert.ok(host.hostKey[PUBLIC_TOOL_KEEPALIVE_STATE_KEY]);
});

test("两个不同 hostKey 对象互不干扰", async () => {
  const hostA = createHost();
  const hostB = createHost();
  const genA1 = hostA.attach("A1");
  const genB1 = hostB.attach("B1");
  assert.equal(genA1.generation, 1);
  assert.equal(genB1.generation, 1);
  assert.equal(hostA.registerCalls, 5);
  assert.equal(hostB.registerCalls, 5);

  // A 进宽限期并触发注销，B 不受影响。
  genA1.dispose();
  const timerA = hostA.latestTimer();
  timerA.fn();
  assert.equal(hostA.disposeCalls, 5);
  assert.equal(hostB.disposeCalls, 0);
  assert.equal(hostA.hostKey[PUBLIC_TOOL_KEEPALIVE_STATE_KEY], undefined);
  assert.ok(hostB.hostKey[PUBLIC_TOOL_KEEPALIVE_STATE_KEY]);
  const resultB = await hostB.tools().get("cluster_task").execute({}, {});
  assert.equal(resultB.label, "B1");

  assert.equal(flushPublicToolKeepaliveNow(hostA.hostKey), false);
  assert.equal(hostB.disposeCalls, 0);

  // B 自己接管：代数独立，仍只注册过一次。
  const genB2 = hostB.attach("B2");
  assert.equal(genB2.generation, 2);
  assert.equal(hostB.registerCalls, 5);
  const resultB2 = await hostB.tools().get("cluster_task").execute({}, {});
  assert.equal(resultB2.label, "B2");
});

test("连续 3 代接管后触发最后一代 dispose+timer，只注销一次首批 5 个真实 disposer", async () => {
  const host = createHost();
  const gen1 = host.attach("g1");
  const proxies = host.tools();

  gen1.dispose();
  const gen2 = host.attach("g2");
  gen2.dispose();
  const gen3 = host.attach("g3");

  assert.equal(host.registerCalls, 5);
  assert.equal(host.disposeCalls, 0);
  assert.equal(host.registrations.length, 5);
  const current = await proxies.get("cluster_task").execute({}, {});
  assert.equal(current.label, "g3");

  gen3.dispose();
  const lastTimer = host.latestTimer();
  lastTimer.fn();

  assert.equal(host.disposeCalls, 5);
  assert.equal(host.registrations.length, 5, "多代接管不得泄漏/新增注册");
  for (const record of host.registrations) assert.equal(record.disposeCalls, 1);
  assert.equal(host.hostKey[PUBLIC_TOOL_KEEPALIVE_STATE_KEY], undefined);

  // 把之前所有被取消的 timer 回调都人为触发一遍，也不得再注销。
  for (const timer of host.timers) timer.fn();
  assert.equal(host.disposeCalls, 5);
});

test("flushPublicToolKeepaliveNow 立即注销且幂等", () => {
  const host = createHost();
  const gen = host.attach("g1");
  assert.equal(gen.generation, 1);
  assert.equal(host.disposeCalls, 0);

  assert.equal(flushPublicToolKeepaliveNow(host.hostKey), true);
  assert.equal(host.disposeCalls, 5);
  for (const record of host.registrations) assert.equal(record.disposeCalls, 1);
  assert.equal(host.hostKey[PUBLIC_TOOL_KEEPALIVE_STATE_KEY], undefined);

  assert.equal(flushPublicToolKeepaliveNow(host.hostKey), false);
  assert.equal(host.disposeCalls, 5);

  // 原代 cleanup 在被显式卸载后不得再安排 timer 或重复注销。
  gen.dispose();
  assert.equal(host.timers.length, 0);
  assert.equal(host.disposeCalls, 5);
});

test("flush 在宽限期中间调用会取消 timer，旧回调不再注销", () => {
  const host = createHost();
  const gen = host.attach("g1");
  gen.dispose();
  const timer = host.latestTimer();
  assert.equal(host.disposeCalls, 0);

  assert.equal(flushPublicToolKeepaliveNow(host.hostKey), true);
  assert.equal(timer.cleared, true);
  assert.equal(host.disposeCalls, 5);

  timer.fn();
  assert.equal(host.disposeCalls, 5);
  assert.equal(host.hostKey[PUBLIC_TOOL_KEEPALIVE_STATE_KEY], undefined);
});

test("cleanup 重复调用幂等：只安排一个 timer，不提前注销", () => {
  const host = createHost();
  const gen = host.attach("g1");
  gen.dispose();
  assert.equal(host.timers.length, 1);
  gen.dispose();
  gen.dispose();
  assert.equal(host.timers.length, 1);
  assert.equal(host.disposeCalls, 0);
  assert.equal(host.timers[0].cleared, false);

  host.timers[0].fn();
  assert.equal(host.disposeCalls, 5);
});

test("新代 delegate 缺工具时 execute 走结构化失败、render 走兜底", async () => {
  const host = createHost();
  const gen1 = host.attach("g1");
  const proxies = host.tools();
  const partial = makeDefinitions("g2").filter((definition) => definition.name !== "cluster_task");
  const gen2 = host.attach("g2", { createDefinitions: () => partial });
  assert.equal(gen2.generation, 2);
  assert.equal(host.registerCalls, 5, "仍不重复注册");

  assert.deepEqual(await proxies.get("cluster_task").execute({}, {}), DELEGATE_UNAVAILABLE);
  assert.deepEqual(
    proxies.get("cluster_task").output.render({}, { ok: false, text: "degraded" }),
    [{ type: "text", text: "degraded" }],
  );
  assert.deepEqual(
    proxies.get("cluster_task").output.render({}, { ok: false }),
    [{ type: "text", text: JSON.stringify({ ok: false }) }],
  );

  // 其它工具仍切到第 2 代。
  const team = await proxies.get("cluster_team").execute({}, {});
  assert.equal(team.label, "g2");
  void gen1;
});
