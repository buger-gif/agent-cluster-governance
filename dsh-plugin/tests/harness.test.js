/**
 * harness.test.js — 测试基座自测：helpers（clock/tmp-state/workspace/actor）与 fake-runner 扩展。
 *
 * 运行：cd dsh-plugin && node --test tests/harness.test.js
 * 这些用例只验证夹具自身契约，不导入 lib/*（fake-runner 的 engine 兼容性由既有 109 测试证明）。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ACTOR_KINDS,
  TRUST_LEVELS,
  assertActorShape,
  bodyActor,
  commandActor,
  makeActor,
  panelActor,
  toolActor,
} from "./helpers/actor.mjs";
import { createClock } from "./helpers/clock.mjs";
import { makeTmpState } from "./helpers/tmp-state.mjs";
import { makeWorkspace } from "./helpers/workspace.mjs";
import {
  baseRequest,
  makeEngine,
  makeRunner,
  settle,
  sha256Hex,
} from "./fake-runner.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, "..", "..");

function assertOutsideRepo(path) {
  const rel = relative(PROJECT_ROOT, path);
  assert.ok(rel === "" || rel.startsWith("..") || isAbsolute(rel), `${path} 不应位于仓库内`);
}

function unitCampaign() {
  return {
    id: "c-harness",
    nodes: [
      { id: "u1", kind: "unit" },
      { id: "v1", kind: "verify" },
      { id: "i1", kind: "integrate" },
      { id: "a1", kind: "audit" },
    ],
  };
}

// ---------------------------------------------------------------- clock

test("clock: now/advance 单调前进，负值拒绝", () => {
  const clock = createClock({ start: 100 });
  assert.equal(clock.now(), 100);
  assert.equal(clock.advance(5), 105);
  assert.equal(clock.now(), 105);
  assert.equal(clock.advance(0), 105);
  assert.throws(() => clock.advance(-1), RangeError);
});

test("clock: timer 到期前不执行，到期时执行且只执行一次", () => {
  const clock = createClock();
  const log = [];
  clock.setTimeout(() => log.push("a"), 1000);
  clock.advance(999);
  assert.deepEqual(log, []);
  assert.equal(clock.pendingCount(), 1);
  clock.advance(1);
  assert.deepEqual(log, ["a"]);
  assert.equal(clock.pendingCount(), 0);
  clock.advance(10_000);
  assert.deepEqual(log, ["a"]);
});

test("clock: 按到期时间排序而非注册顺序", () => {
  const clock = createClock();
  const log = [];
  clock.setTimeout(() => log.push("late"), 20);
  clock.setTimeout(() => log.push("early"), 10);
  clock.advance(20);
  assert.deepEqual(log, ["early", "late"]);
});

test("clock: 同一到期时间按注册顺序；回调内新注册且窗口内到期的 timer 也执行", () => {
  const clock = createClock();
  const log = [];
  clock.setTimeout(() => {
    log.push(`first@${clock.now()}`);
    clock.setTimeout(() => log.push(`nested@${clock.now()}`), 5);
  }, 10);
  clock.setTimeout(() => log.push(`second@${clock.now()}`), 10);
  clock.advance(10); // nested 到期 15 > 10，本次不执行
  assert.deepEqual(log, ["first@10", "second@10"]);
  clock.advance(5);
  assert.deepEqual(log, ["first@10", "second@10", "nested@15"]);
});

test("clock: clearTimeout 幂等，清除后不执行并释放 pending", () => {
  const clock = createClock();
  const log = [];
  const id = clock.setTimeout(() => log.push("x"), 10);
  assert.equal(clock.pendingCount(), 1);
  assert.equal(clock.clearTimeout(id), true);
  assert.equal(clock.clearTimeout(id), false);
  clock.advance(10);
  assert.deepEqual(log, []);
  assert.equal(clock.pendingCount(), 0);
});

test("clock: runPending 只跑调用瞬间快照，按到期推进 now", () => {
  const clock = createClock();
  const log = [];
  clock.setTimeout(() => {
    log.push(`a@${clock.now()}`);
    clock.setTimeout(() => log.push("nested"), 0);
  }, 10);
  clock.setTimeout(() => log.push(`b@${clock.now()}`), 20);
  assert.equal(clock.runPending(), 2);
  assert.deepEqual(log, ["a@10", "b@20"]);
  assert.equal(clock.now(), 20);
  assert.equal(clock.pendingCount(), 1); // nested 留给下一次
  assert.equal(clock.runPending(), 1);
  assert.deepEqual(log, ["a@10", "b@20", "nested"]);
});

test("clock: runPending 跳过已被回调 clear 的 timer", () => {
  const clock = createClock();
  const log = [];
  let second = null;
  clock.setTimeout(() => {
    log.push("a");
    clock.clearTimeout(second);
  }, 10);
  second = clock.setTimeout(() => log.push("b"), 20);
  assert.equal(clock.runPending(), 1);
  assert.deepEqual(log, ["a"]);
  assert.equal(clock.pendingCount(), 0);
});

test("clock: 不真等待——advance 1 小时在同步栈内完成", () => {
  const clock = createClock();
  let ran = false;
  clock.setTimeout(() => {
    ran = true;
  }, 60 * 60 * 1000);
  clock.advance(60 * 60 * 1000);
  assert.equal(ran, true);
});

test("clock: 回调抛错时 now 停在 due，其余 timer 保留可继续推进", () => {
  const clock = createClock();
  const log = [];
  clock.setTimeout(() => {
    throw new Error("boom");
  }, 10);
  clock.setTimeout(() => log.push("later"), 20);
  assert.throws(() => clock.advance(100), /boom/);
  assert.equal(clock.now(), 10);
  assert.equal(clock.pendingCount(), 1);
  clock.advance(10);
  assert.deepEqual(log, ["later"]);
});

test("clock: 非法参数抛 TypeError", () => {
  assert.throws(() => createClock({ start: Number.NaN }), TypeError);
  const clock = createClock();
  assert.throws(() => clock.setTimeout("nope"), TypeError);
  assert.throws(() => clock.setTimeout(() => {}, Number.POSITIVE_INFINITY), TypeError);
  assert.throws(() => clock.advance(Number.NaN), TypeError);
});

// ------------------------------------------------------------ tmp-state

test("tmp-state: 目录在系统临时区、不落仓库，cleanup 递归且幂等", () => {
  const tmp = makeTmpState();
  try {
    assertOutsideRepo(tmp.dir);
    assert.ok(tmp.dir.startsWith(tmpdir()));
    assert.equal(existsSync(tmp.dir), true);
    mkdirSync(join(tmp.dir, "nested"), { recursive: true });
    writeFileSync(join(tmp.dir, "nested/a.txt"), "x");
    tmp.cleanup();
    assert.equal(existsSync(tmp.dir), false);
    tmp.cleanup(); // 幂等
  } finally {
    tmp.cleanup();
  }
});

test("tmp-state: 每次独立目录，prefix 含路径分隔符拒绝", () => {
  const a = makeTmpState({ prefix: "agent-cluster-a-" });
  const b = makeTmpState({ prefix: "agent-cluster-b-" });
  try {
    assert.notEqual(a.dir, b.dir);
  } finally {
    a.cleanup();
    b.cleanup();
  }
  assert.throws(() => makeTmpState({ prefix: "../escape-" }), TypeError);
  assert.throws(() => makeTmpState({ prefix: "a/b-" }), TypeError);
});

// ------------------------------------------------------------- workspace

test("workspace: 初始文件、嵌套写入、读取、exists 与 cleanup", () => {
  const ws = makeWorkspace({ files: { "docs/a.md": "hello" } });
  try {
    assert.equal(ws.read("docs/a.md"), "hello");
    assert.equal(ws.exists("docs/a.md"), true);
    assert.equal(ws.exists("docs/missing.md"), false);
    const written = ws.write("nested/deep/b.txt", "世界");
    assert.equal(isAbsolute(written), true);
    assert.ok(written.startsWith(`${ws.root}${sep}`));
    assert.equal(ws.read("nested/deep/b.txt"), "世界");
    assert.equal(realpathSync(ws.root), ws.root); // root 已 realpath
  } finally {
    ws.cleanup();
  }
  assert.equal(ws.exists("docs/a.md"), false);
  ws.cleanup(); // 幂等
});

test("workspace: 初始文件支持数组形式", () => {
  const ws = makeWorkspace({ files: [{ path: "a.txt", content: "1" }, { path: "b/c.txt", content: "2" }] });
  try {
    assert.equal(ws.read("a.txt"), "1");
    assert.equal(ws.read("b/c.txt"), "2");
  } finally {
    ws.cleanup();
  }
});

test("workspace: 绝对路径、..、反斜杠越界拒绝；abs 始终在根内", () => {
  const ws = makeWorkspace();
  try {
    assert.throws(() => ws.write("../escape.txt", "x"), /\.\./);
    assert.throws(() => ws.write("a/../../escape.txt", "x"), /\.\./);
    assert.throws(() => ws.write("/tmp/escape.txt", "x"), /绝对路径/);
    assert.throws(() => ws.write("a\\b.txt", "x"), /反斜杠/);
    assert.throws(() => ws.read("../x"), /\.\./);
    assert.throws(() => ws.exists("/etc/hosts"), /绝对路径/);
    assert.throws(() => ws.symlink("../link", "target"), /\.\./);
    const inside = ws.abs("a/b.txt");
    assert.ok(inside.startsWith(`${ws.root}${sep}`));
  } finally {
    ws.cleanup();
  }
});

test("workspace: symlink 可指向根内或根外，cleanup 不删根外文件", () => {
  const outside = makeTmpState();
  writeFileSync(join(outside.dir, "secret.txt"), "secret");
  const ws = makeWorkspace();
  try {
    ws.write("inside.txt", "inside");
    ws.symlink("links/inside.txt", "../inside.txt");
    assert.equal(ws.read("links/inside.txt"), "inside");
    ws.symlink("escape.txt", join(outside.dir, "secret.txt"));
    assert.equal(ws.read("escape.txt"), "secret");
    // 非法 target 拒绝，但不留下半成品路径
    assert.throws(() => ws.symlink("bad.txt", ""), TypeError);
  } finally {
    ws.cleanup();
    assert.equal(existsSync(join(outside.dir, "secret.txt")), true);
    outside.cleanup();
  }
});

// ----------------------------------------------------------------- actor

test("actor: panelActor 是唯一 human/verified，且冻结", () => {
  const actor = panelActor();
  assert.deepEqual({ ...actor }, {
    principalId: "owner:local",
    kind: "human",
    origin: "panel",
    trust: "verified",
  });
  assert.equal(Object.isFrozen(actor), true);
  assert.throws(() => {
    actor.trust = "unverified";
  }, TypeError);
  assertActorShape(actor);
});

test("actor: tool/command 保持 agent，command 的 name 不提升为 human", () => {
  const tool = toolActor("s1");
  assert.deepEqual({ ...tool }, {
    principalId: "agent:s1",
    kind: "agent",
    origin: "tool",
    trust: "host",
  });
  const command = commandActor({ sessionId: "s2", name: "lead" });
  assert.deepEqual({ ...command }, {
    principalId: "agent:s2",
    kind: "agent",
    origin: "command",
    trust: "host",
  });
  assert.equal(commandActor("s3").principalId, "agent:s3");
  assert.equal(commandActor({ id: "s4" }).principalId, "agent:s4");
});

test("actor: bodyActor 永远 unverified anonymous，principalId 稳定", () => {
  const body = bodyActor();
  assert.deepEqual({ ...body }, {
    principalId: "anonymous",
    kind: "agent",
    origin: "body",
    trust: "unverified",
  });
  assert.equal(bodyActor().principalId, body.principalId);
  assert.equal(panelActor().principalId, panelActor().principalId);
  assert.equal(toolActor("x").principalId, toolActor("x").principalId);
});

test("actor: makeActor 拒绝未知 kind/trust，常量冻结", () => {
  assert.throws(() => makeActor({ kind: "robot" }), TypeError);
  assert.throws(() => makeActor({ trust: "trusted" }), TypeError);
  assert.throws(() => makeActor({ principalId: "" }), TypeError);
  assert.throws(() => assertActorShape({ principalId: "x", kind: "human", origin: "panel", trust: "nope" }), TypeError);
  assert.deepEqual([...ACTOR_KINDS], ["human", "agent", "integration"]);
  assert.deepEqual([...TRUST_LEVELS], ["host", "verified", "unverified"]);
  assert.equal(Object.isFrozen(ACTOR_KINDS), true);
});

// ------------------------------------------------------------ fake-runner

test("fake-runner: 默认文本模式保持旧输出（无 envelope、tokens/structured 不变）", async () => {
  const runner = makeRunner();
  const campaign = unitCampaign();
  const unit = await runner.execute({ campaign, node: { id: "u1", kind: "unit", attempts: 1 }, prompt: "p" });
  assert.equal(unit.status, "completed");
  assert.equal(unit.sessionId, "sess-u1-c-harness");
  assert.deepEqual(unit.tokens, { input: 10, output: 5 });
  assert.equal("envelope" in unit, false);
  assert.equal(unit.structured.status, "completed");
  assert.match(unit.text, /```json/);

  const verify = await runner.execute({ campaign, node: { id: "v1", kind: "verify", attempts: 1 }, prompt: "p" });
  assert.deepEqual(verify.structured.acceptedUnitIds, ["u1"]);
  assert.equal(verify.structured.pass, true);
  const audit = await runner.execute({ campaign, node: { id: "a1", kind: "audit", attempts: 1 }, prompt: "p" });
  assert.equal(audit.structured.pass, true);
  const integrate = await runner.execute({ campaign, node: { id: "i1", kind: "integrate", attempts: 1 }, prompt: "p" });
  assert.match(integrate.structured.summary, /集成完成/);
  assert.equal(runner.calls.length, 4);
  assert.equal(runner.calls[0].nodeId, "u1");

  assert.deepEqual(await runner.steerNode("s1", "补一句"), { delivery: "inline" });
  assert.deepEqual(runner.steerCalls, [{ sessionId: "s1", text: "补一句" }]);
});

test("fake-runner: 默认失败路径仍是 failed + 重试一次（无 envelope）", async () => {
  const runner = makeRunner({ failFirst: true });
  const campaign = unitCampaign();
  const first = await runner.execute({ campaign, node: { id: "u1", kind: "unit", attempts: 1 }, prompt: "p" });
  assert.equal(first.status, "failed");
  assert.equal(first.error, "合成失败一次");
  assert.deepEqual(first.tokens, { input: 1, output: 1 });
  assert.equal("envelope" in first, false);
  const second = await runner.execute({ campaign, node: { id: "u1", kind: "unit", attempts: 2 }, prompt: "p" });
  assert.equal(second.status, "completed");
});

test("fake-runner: envelope:true 产出冻结字段、textBlob hash 与合法时间", async () => {
  const runner = makeRunner({ envelope: true });
  const node = {
    id: "u1",
    kind: "unit",
    attempts: 2,
    model: { provider: "moonshot", model: "kimi-k3", family: "kimi" },
  };
  const outcome = await runner.execute({ campaign: unitCampaign(), node, prompt: "p" });
  const env = outcome.envelope;
  assert.ok(env);
  assert.equal(env.schemaVersion, 1);
  assert.equal(env.campaignId, "c-harness");
  assert.equal(env.nodeId, "u1");
  assert.equal(env.attemptId, "a0002");
  assert.equal(env.executionRevision, "er_0000000000000000");
  assert.equal(env.constraintRevision, "cr_0000000000000000");
  assert.equal(env.status, "completed");
  assert.equal(env.summary, "u1 完成");
  assert.deepEqual(env.actualModel, { provider: "moonshot", model: "kimi-k3", family: "kimi" });
  assert.equal(env.textBlob.hash, sha256Hex(outcome.text));
  assert.equal(env.textBlob.bytes, Buffer.byteLength(outcome.text, "utf8"));
  assert.deepEqual(env.artifacts, []);
  assert.deepEqual(env.constraintChecks, []);
  assert.deepEqual(env.addenda, []);
  assert.equal(env.sessionId, "sess-u1-c-harness");
  assert.equal(Number.isNaN(Date.parse(env.startedAt)), false);
  assert.equal(Number.isNaN(Date.parse(env.endedAt)), false);
  // 旧字段不受影响
  assert.equal(outcome.status, "completed");
  assert.match(outcome.text, /```json/);
});

test("fake-runner: envelope 覆盖对象与函数（含返回 false 关闭单节点）", async () => {
  const artifacts = [{
    artifactId: "af_0123456789ab",
    workspaceId: "ws-main",
    path: "docs/a.md",
    hash: "0".repeat(64),
    bytes: 8,
  }];
  const runner = makeRunner({
    envelope: {
      executionRevision: "er_abcdef012345678",
      artifacts,
      constraintChecks: [{ constraintId: "ct_1", ok: true, evidenceIds: ["af_0123456789ab"] }],
      addenda: [{ constraintRevision: "cr_x", operationIds: [], deliveryId: "dl_1", acknowledged: false }],
      status: "blocked",
      summary: "人工阻塞",
    },
  });
  const env = (await runner.execute({ campaign: unitCampaign(), node: { id: "u1", kind: "unit", attempts: 1 }, prompt: "p" })).envelope;
  assert.equal(env.executionRevision, "er_abcdef012345678");
  assert.deepEqual(env.artifacts, artifacts);
  assert.deepEqual(env.constraintChecks, [{ constraintId: "ct_1", ok: true, evidenceIds: ["af_0123456789ab"] }]);
  assert.equal(env.addenda[0].acknowledged, false);
  assert.equal(env.status, "blocked");
  assert.equal(env.summary, "人工阻塞");

  const selective = makeRunner({ envelope: (ctx) => (ctx.kind === "verify" ? false : { summary: `${ctx.kind} 夹具` }) });
  const unit = await selective.execute({ campaign: unitCampaign(), node: { id: "u1", kind: "unit", attempts: 1 }, prompt: "p" });
  assert.equal(unit.envelope.summary, "unit 夹具");
  const verify = await selective.execute({ campaign: unitCampaign(), node: { id: "v1", kind: "verify", attempts: 1 }, prompt: "p" });
  assert.equal("envelope" in verify, false);
});

test("fake-runner: structured 对象/函数浅合并，null 清空，text 仍保留默认", async () => {
  const runner = makeRunner({ structured: { pass: false, summary: "强制不通过" } });
  const verify = await runner.execute({ campaign: unitCampaign(), node: { id: "v1", kind: "verify", attempts: 1 }, prompt: "p" });
  assert.equal(verify.structured.pass, false);
  assert.equal(verify.structured.summary, "强制不通过");
  assert.equal(verify.structured.status, "completed"); // 默认字段保留
  assert.match(verify.text, /"pass":true/); // structured 覆盖不重写 text（契约明确）

  const selective = makeRunner({ structured: (ctx) => (ctx.kind === "audit" ? { pass: false } : undefined) });
  const audit = await selective.execute({ campaign: unitCampaign(), node: { id: "a1", kind: "audit", attempts: 1 }, prompt: "p" });
  assert.equal(audit.structured.pass, false);
  const unit = await selective.execute({ campaign: unitCampaign(), node: { id: "u1", kind: "unit", attempts: 1 }, prompt: "p" });
  assert.equal(unit.structured.pass, true);

  const cleared = makeRunner({ structured: () => null });
  const none = await cleared.execute({ campaign: unitCampaign(), node: { id: "u1", kind: "unit", attempts: 1 }, prompt: "p" });
  assert.equal(none.structured, null);
});

test("fake-runner: steerThrows 默认成功，true/函数可抛错且仍记录调用", async () => {
  const throwing = makeRunner({ steerThrows: true });
  await assert.rejects(() => throwing.steerNode("s1", "x"), /steer 失败/);
  assert.deepEqual(throwing.steerCalls, [{ sessionId: "s1", text: "x" }]);

  const custom = makeRunner({ steerThrows: () => new Error("custom steer") });
  await assert.rejects(() => custom.steerNode("s1", "x"), /custom steer/);

  const selective = makeRunner({ steerThrows: (sessionId) => (sessionId === "bad" ? new Error("bad session") : null) });
  assert.deepEqual(await selective.steerNode("good", "x"), { delivery: "inline" });
  await assert.rejects(() => selective.steerNode("bad", "y"), /bad session/);
});

test("fake-runner: envelope 模式不改变 engine 行为（真实 campaign 仍可跑完）", async () => {
  const tmp = makeTmpState();
  try {
    const runner = makeRunner({ envelope: true });
    const { engine } = makeEngine(tmp.dir, runner);
    await engine.init();
    const started = await engine.startCampaign(baseRequest({ plan: { units: [{ title: "单", prompt: "做" }], verify: true } }));
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const final = await settle(engine, started.campaign.id);
    assert.equal(final.status, "completed");
    assert.equal(final.units[0].status, "accepted");
    // 单 unit 计划：至少经过 unit 执行与独立 verify（audit 由 verify 覆盖）
    assert.ok(runner.calls.length >= 2);
    assert.ok(runner.calls.some((c) => c.nodeId === started.campaign.units[0].id));
    assert.ok(runner.calls.some((c) => c.kind === "verify"));
  } finally {
    tmp.cleanup();
  }
});

// --------------------------------------------------------------- fixtures

test("fixtures: 合法 envelope 夹具 hash/字段自洽，非法夹具确实非法", () => {
  const valid = JSON.parse(readFileSync(join(HERE, "fixtures/result-envelope.valid.json"), "utf8"));
  for (const key of [
    "schemaVersion",
    "campaignId",
    "nodeId",
    "attemptId",
    "executionRevision",
    "status",
    "summary",
    "textBlob",
    "artifacts",
    "constraintChecks",
    "addenda",
    "actualModel",
    "sessionId",
    "startedAt",
    "endedAt",
  ]) {
    assert.ok(key in valid, `合法夹具缺字段 ${key}`);
  }
  assert.equal(valid.schemaVersion, 1);
  assert.match(valid.executionRevision, /^er_[a-f0-9]{16}$/);
  assert.match(valid.constraintRevision, /^cr_[a-f0-9]{16}$/);
  assert.match(valid.textBlob.hash, /^[a-f0-9]{64}$/);
  assert.equal(valid.textBlob.hash, sha256Hex("fixture envelope text\n"));
  assert.equal(valid.textBlob.bytes, Buffer.byteLength("fixture envelope text\n"));
  assert.equal(valid.artifacts[0].hash, sha256Hex("fixture artifact body\n"));
  assert.equal(valid.artifacts[0].bytes, Buffer.byteLength("fixture artifact body\n"));
  assert.equal(valid.constraintChecks[0].constraintId, "ct_0123456789ab");
  assert.equal(valid.addenda[0].acknowledged, true);

  const invalid = JSON.parse(readFileSync(join(HERE, "fixtures/result-envelope.invalid.json"), "utf8"));
  assert.equal(invalid.schemaVersion, 2);
  assert.equal(invalid.nodeId, undefined);
  assert.equal(invalid.executionRevision, undefined);
  assert.equal(invalid.status, "bogus");
  assert.equal(invalid.textBlob.bytes < 0, true);
  assert.equal(invalid.artifacts[0].path.startsWith("../"), true);
});
