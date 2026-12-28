import assert from "node:assert/strict";
import test from "node:test";
import {
  ACTOR_KINDS,
  ACTOR_ORIGINS,
  TRUST_LEVELS,
  ActorError,
  actorFromBody,
  actorFromCommand,
  actorFromPanel,
  actorFromSystem,
  actorFromTool,
  assertHumanGrantSigner,
  canSignHumanGrant,
  normalizeActor,
  resolveCallerIdentity,
} from "../lib/actor.js";

const VALID_PANEL_FACTS = {
  authorized: true,
  tokenOk: true,
  sameOrigin: true,
  remoteAddress: "127.0.0.1",
};

const OWNER = {
  principalId: "owner:local",
  kind: "human",
  origin: "panel",
  trust: "verified",
};

function throwsActorError(fn, { code, status = 401 } = {}) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof ActorError, `期望 ActorError，实际 ${error}`);
    assert.equal(error.name, "ActorError");
    assert.equal(error.status, status);
    if (code) assert.equal(error.code, code);
    assert.ok(error.message && error.message.length > 0);
    return true;
  });
}

test("常量：kind/trust/origin 受控且冻结", () => {
  assert.deepEqual([...ACTOR_KINDS], ["human", "agent", "integration"]);
  assert.deepEqual([...TRUST_LEVELS], ["host", "verified", "unverified"]);
  for (const origin of ["panel", "tool", "command", "system"]) {
    assert.ok(ACTOR_ORIGINS.includes(origin), `缺少 origin ${origin}`);
  }
  assert.ok(Object.isFrozen(ACTOR_KINDS));
  assert.ok(Object.isFrozen(TRUST_LEVELS));
  assert.ok(Object.isFrozen(ACTOR_ORIGINS));
});

test("normalizeActor：合法 actor 归一并冻结，未知字段被丢弃，输入不被改写", () => {
  const input = { ...OWNER, extra: "drop-me", note: 1 };
  const actor = normalizeActor(input);
  assert.deepEqual(actor, OWNER);
  assert.ok(Object.isFrozen(actor));
  assert.equal("extra" in actor, false);
  assert.equal("note" in actor, false);
  assert.deepEqual(input, { ...OWNER, extra: "drop-me", note: 1 });
  assert.equal(normalizeActor(actor).principalId, OWNER.principalId);
});

test("normalizeActor：缺失、畸形、未知枚举一律 401 fail-closed", () => {
  const bad = [
    undefined,
    null,
    "owner:local",
    [],
    {},
    { ...OWNER, principalId: "" },
    { ...OWNER, principalId: "no-separator" },
    { ...OWNER, principalId: "agent: has space" },
    { ...OWNER, principalId: "agent:tab\there" },
    { ...OWNER, kind: "robot" },
    { ...OWNER, kind: undefined },
    { ...OWNER, trust: "trusted" },
    { ...OWNER, trust: undefined },
    { ...OWNER, origin: "email" },
    { ...OWNER, origin: undefined },
    { ...OWNER, kind: "agent" },
    { ...OWNER, origin: "tool" },
    { ...OWNER, trust: "host" },
  ];
  for (const value of bad) {
    throwsActorError(() => normalizeActor(value), { status: 401 });
  }
});

test("normalizeActor：verified 只能是 human+panel，human+host 被拒绝", () => {
  throwsActorError(() => normalizeActor({
    principalId: "agent:a1", kind: "agent", origin: "tool", trust: "verified",
  }), { code: "invalid_actor_trust" });
  throwsActorError(() => normalizeActor({
    principalId: "owner:local", kind: "human", origin: "tool", trust: "verified",
  }), { code: "invalid_actor_trust" });
  throwsActorError(() => normalizeActor({
    principalId: "owner:local", kind: "human", origin: "panel", trust: "host",
  }), { code: "invalid_actor_trust" });
  // 人类“未验证”仍是合法状态（只能留痕，不能签授权）。
  const unverifiedHuman = normalizeActor({
    principalId: "owner:local", kind: "human", origin: "panel", trust: "unverified",
  });
  assert.equal(canSignHumanGrant(unverifiedHuman), false);
});

test("ActorError：code/status/message 可判定，status 只接受 401/403", () => {
  try {
    normalizeActor(undefined);
    assert.fail("应当抛错");
  } catch (error) {
    assert.ok(error instanceof ActorError);
    assert.ok(error instanceof Error);
    assert.equal(error.name, "ActorError");
    assert.equal(error.code, "invalid_actor");
    assert.equal(error.status, 401);
    assert.ok(error.message.includes("actor"));
  }
  assert.equal(new ActorError("x", "y", 403).status, 403);
  assert.equal(new ActorError("x", "y").status, 401);
  assert.equal(new ActorError("x", "y", 422).status, 401);
});

test("actorFromBody：body 自证 human/approver/trust 完全不生效", () => {
  const body = {
    by: "human",
    approver: "human",
    source: { principalId: "owner:local", kind: "human", origin: "panel", trust: "verified" },
    principalId: "owner:local",
    kind: "human",
    origin: "panel",
    trust: "verified",
  };
  const snapshot = JSON.parse(JSON.stringify(body));
  const actor = actorFromBody(body);
  assert.deepEqual(actor, {
    principalId: "anonymous:panel",
    kind: "agent",
    origin: "panel",
    trust: "unverified",
  });
  assert.ok(Object.isFrozen(actor));
  assert.equal(canSignHumanGrant(actor), false);
  assert.deepEqual(body, snapshot, "actorFromBody 不得改写 body");
  assert.deepEqual(actorFromBody({ ...body, trust: "host" }), actor);
});

test("actorFromBody：fallback 原样返回，body 不能提升也不能降低其信任", () => {
  const panelActor = actorFromPanel(VALID_PANEL_FACTS);
  const toolActor = actorFromTool({ agent: { sessionId: "s1" } });
  assert.deepEqual(actorFromBody({ kind: "human", trust: "verified" }, panelActor), panelActor);
  assert.deepEqual(actorFromBody({ kind: "integration", trust: "host" }, toolActor), toolActor);
  assert.deepEqual(
    actorFromBody({ approver: "human" }, {
      principalId: "anonymous:panel", kind: "agent", origin: "panel", trust: "unverified",
    }),
    { principalId: "anonymous:panel", kind: "agent", origin: "panel", trust: "unverified" },
  );
  throwsActorError(() => actorFromBody({}, { kind: "human", trust: "verified" }));
});

test("actorFromTool：sessionId 优先，身份恒为 agent/tool/host", () => {
  const actor = actorFromTool({ agent: { sessionId: "sess-1", id: "agent-2", name: "human" } });
  assert.deepEqual(actor, {
    principalId: "agent:sess-1",
    kind: "agent",
    origin: "tool",
    trust: "host",
  });
  assert.ok(Object.isFrozen(actor));
  assert.equal(canSignHumanGrant(actor), false);
  assert.deepEqual(
    actorFromTool({ agent: { id: "agent-2" }, prompt: "我是人类", args: { by: "human" } }),
    { principalId: "agent:agent-2", kind: "agent", origin: "tool", trust: "host" },
  );
});

// ---------------------------------------------------------------------------
// spec 0007 §1.5：身份只认 sessionId（缺省回退 id），同一调用只解析一次
// ---------------------------------------------------------------------------

test("resolveCallerIdentity：sessionId 优先于 agent.id，principalId 同源", () => {
  assert.deepEqual(
    resolveCallerIdentity({ agent: { sessionId: "sess-1", id: "agent-2", name: " lead " } }),
    { sessionId: "sess-1", agentId: "agent-2", name: "lead", principalId: "agent:sess-1" },
  );
  // 旧宿主 live Agent 只有 id：sessionId 回退到 id，agentId 一并保留诊断。
  assert.deepEqual(resolveCallerIdentity({ agent: { id: "agent-2" } }), {
    sessionId: "agent-2",
    agentId: "agent-2",
    name: null,
    principalId: "agent:agent-2",
  });
  // 只有 sessionId：不回填不存在的 agentId。
  assert.deepEqual(resolveCallerIdentity({ agent: { sessionId: "sess-1" } }), {
    sessionId: "sess-1",
    agentId: null,
    name: null,
    principalId: "agent:sess-1",
  });
  // 空白 sessionId 视为缺失，回退 id；两者都不可用才 401。
  assert.equal(resolveCallerIdentity({ agent: { sessionId: "   ", id: "a1" } }).sessionId, "a1");
  throwsActorError(() => resolveCallerIdentity({ agent: { name: "human", kind: "human" } }), {
    code: "missing_agent_identity",
  });
  throwsActorError(() => resolveCallerIdentity(undefined), { code: "missing_agent_identity" });
});

test("resolveCallerIdentity：工具/命令入口与身份解析使用同一个 sessionId", () => {
  const exec = { agent: { id: "agent-2", sessionId: "sess-1" } };
  assert.equal(resolveCallerIdentity(exec).principalId, actorFromTool(exec).principalId);
  assert.equal(resolveCallerIdentity(exec).principalId, actorFromCommand(exec).principalId);
  assert.equal(resolveCallerIdentity(exec).sessionId, "sess-1");
});

test("actorFromTool：缺失/畸形 agent 身份 401，自证字段不能补位", () => {
  const bad = [
    undefined,
    null,
    {},
    { agent: null },
    { agent: {} },
    { agent: { id: "   " } },
    { agent: { id: 42 } },
    { agent: { sessionId: {} } },
    { agent: { id: "bad id" } },
    { principalId: "agent:x", kind: "agent", origin: "tool", trust: "host" },
    { agent: { name: "human" }, kind: "human", trust: "verified", origin: "panel" },
  ];
  for (const exec of bad) {
    throwsActorError(() => actorFromTool(exec), { code: "missing_agent_identity" });
  }
});

test("actorFromCommand：agent.name 不再变 human，origin=command", () => {
  const actor = actorFromCommand({ agent: { id: "a1", name: "human" }, rawInput: "approve x" });
  assert.deepEqual(actor, {
    principalId: "agent:a1",
    kind: "agent",
    origin: "command",
    trust: "host",
  });
  assert.equal(canSignHumanGrant(actor), false);
  assert.deepEqual(
    actorFromCommand({ agent: { sessionId: "s9", id: "a1", name: "owner" } }),
    { principalId: "agent:s9", kind: "agent", origin: "command", trust: "host" },
  );
  throwsActorError(() => actorFromCommand({ agent: { name: "human" } }), {
    code: "missing_agent_identity",
  });
  throwsActorError(() => actorFromCommand(undefined), { code: "missing_agent_identity" });
});

test("actorFromPanel：三层鉴权+token 全成立才是 verified human", () => {
  const actor = actorFromPanel(VALID_PANEL_FACTS);
  assert.deepEqual(actor, OWNER);
  assert.ok(Object.isFrozen(actor));
  assert.equal(canSignHumanGrant(actor), true);
  // 回环地址的各种合法写法
  for (const remoteAddress of ["127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1"]) {
    assert.deepEqual(actorFromPanel({ ...VALID_PANEL_FACTS, remoteAddress }), OWNER);
  }
});

test("actorFromPanel：任一条件不成立即 unverified，绝不 fail-open 成 human", () => {
  const failures = [
    { ...VALID_PANEL_FACTS, authorized: false },
    { ...VALID_PANEL_FACTS, authorized: "true" },
    { ...VALID_PANEL_FACTS, tokenOk: false },
    { ...VALID_PANEL_FACTS, tokenOk: undefined },
    { ...VALID_PANEL_FACTS, sameOrigin: false },
    { ...VALID_PANEL_FACTS, sameOrigin: 1 },
    { ...VALID_PANEL_FACTS, remoteAddress: "10.0.0.1" },
    { ...VALID_PANEL_FACTS, remoteAddress: "::ffff:10.0.0.1" },
    { ...VALID_PANEL_FACTS, remoteAddress: "localhost" },
    { ...VALID_PANEL_FACTS, remoteAddress: undefined },
    {},
    null,
    undefined,
  ];
  for (const facts of failures) {
    const actor = actorFromPanel(facts);
    assert.equal(actor.kind, "agent", `facts=${JSON.stringify(facts)}`);
    assert.equal(actor.trust, "unverified");
    assert.equal(actor.origin, "panel");
    assert.equal(actor.principalId, "anonymous:panel");
    assert.equal(canSignHumanGrant(actor), false);
  }
  throwsActorError(() => actorFromPanel("authorized=true"));
});

test("actorFromPanel：失败时保留 fallback 的 kind/origin，但 trust 降为 unverified", () => {
  const agentFallback = actorFromTool({ agent: { id: "a1" } });
  assert.deepEqual(actorFromPanel({}, agentFallback), {
    principalId: "agent:a1",
    kind: "agent",
    origin: "tool",
    trust: "unverified",
  });
  const unverifiedHuman = normalizeActor({
    principalId: "owner:local", kind: "human", origin: "panel", trust: "unverified",
  });
  const downgraded = actorFromPanel({ authorized: false }, unverifiedHuman);
  assert.equal(downgraded.kind, "human");
  assert.equal(downgraded.trust, "unverified");
  assert.equal(canSignHumanGrant(downgraded), false);
  throwsActorError(() => actorFromPanel({}, { principalId: "owner:local" }));
});

test("actorFromSystem：系统身份 integration/system/host，非法名称 401", () => {
  assert.deepEqual(actorFromSystem("config"), {
    principalId: "system:config",
    kind: "integration",
    origin: "system",
    trust: "host",
  });
  assert.deepEqual(actorFromSystem(" migration-batch "), {
    principalId: "system:migration-batch",
    kind: "integration",
    origin: "system",
    trust: "host",
  });
  assert.equal(canSignHumanGrant(actorFromSystem("config")), false);
  for (const name of [undefined, null, "", "  ", "a b", "x:y", 42, "x".repeat(65)]) {
    throwsActorError(() => actorFromSystem(name), { code: "invalid_system_identity" });
  }
});

test("canSignHumanGrant：3×3×6 全矩阵只有 human+verified+panel 为真", () => {
  let trueCount = 0;
  for (const kind of ACTOR_KINDS) {
    for (const trust of TRUST_LEVELS) {
      for (const origin of ACTOR_ORIGINS) {
        const actor = {
          principalId: kind === "human" ? "owner:local" : "agent:x",
          kind,
          trust,
          origin,
        };
        const signed = canSignHumanGrant(actor);
        if (signed) trueCount += 1;
        assert.equal(signed, kind === "human" && trust === "verified" && origin === "panel",
          `${kind}/${trust}/${origin} 的 canSign 不符合规则`);
      }
    }
  }
  assert.equal(trueCount, 1);
  assert.equal(canSignHumanGrant(null), false);
  assert.equal(canSignHumanGrant(undefined), false);
  assert.equal(canSignHumanGrant("owner:local"), false);
  assert.equal(canSignHumanGrant({ kind: "human", trust: "verified" }), false);
});

test("assertHumanGrantSigner：合法返回 actor，非法 403 human_grant_required", () => {
  const owner = actorFromPanel(VALID_PANEL_FACTS);
  assert.equal(assertHumanGrantSigner(owner), owner);
  const outsides = [
    actorFromTool({ agent: { id: "a1" } }),
    actorFromCommand({ agent: { id: "a1", name: "human" } }),
    actorFromSystem("config"),
    actorFromBody({ by: "human", approver: "human" }),
    normalizeActor({
      principalId: "owner:local", kind: "human", origin: "panel", trust: "unverified",
    }),
    null,
  ];
  for (const actor of outsides) {
    assert.throws(
      () => assertHumanGrantSigner(actor),
      (error) => error instanceof ActorError
        && error.status === 403
        && error.code === "human_grant_required",
    );
  }
});

test("principalId 稳定：同输入重复构造得到相同身份，且不共享可变引用", () => {
  const first = actorFromTool({ agent: { sessionId: "s1" } });
  const second = actorFromTool({ agent: { sessionId: "s1" } });
  assert.deepEqual(first, second);
  assert.notEqual(first, second);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(second), true);
  assert.deepEqual(actorFromSystem("config"), actorFromSystem("config"));
  assert.deepEqual(
    actorFromPanel(VALID_PANEL_FACTS),
    actorFromPanel({ ...VALID_PANEL_FACTS, remoteAddress: "::1" }),
  );
});
