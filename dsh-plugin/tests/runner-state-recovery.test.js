import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { NodeRunner } from "../lib/runner.js";
import { createHost, makeCampaign, makeNode, makeEnvelope, envelopeText, HASH_A, until } from "./helpers/host.mjs";
import { createClock } from "./helpers/clock.mjs";

function realReadOnlyHost(options = {}) {
  const host = createHost(options);
  host.services.delete("sandbox");
  const presets = host.services.get("permissionPresets");
  delete presets.setPreset;
  let currentReads = 0;
  presets.set = async (session, preset) => {
    if (!session || typeof session !== "object") throw new Error("permissionPresets.set 需要 session 对象");
    if (host.settings.setPresetApplies) session.preset = preset;
    return { accepted: true };
  };
  presets.current = async (session) => {
    if (!session || typeof session !== "object") throw new Error("permissionPresets.current 需要 session 对象");
    currentReads += 1;
    if (host.settings.currentTamperAfter && currentReads > host.settings.currentTamperAfter) return "workspace-write";
    return session.preset ?? null;
  };
  const controller = host.services.get("sessionController");
  const resolveAgent = controller.resolveAgent.bind(controller);
  controller.resolveAgent = async (sessionId) => {
    const resolved = await resolveAgent(sessionId);
    const meta = host.sessions.get(sessionId);
    if (!meta) return resolved;
    if (!meta.session) meta.session = { id: sessionId, preset: null };
    return { ...resolved, agent: { ...(resolved?.agent || {}), session: meta.session } };
  };
  return host;
}

function setup(t, hostOptions = {}, config = {}, runnerOptions = {}) {
  const host = realReadOnlyHost(hostOptions);
  const runner = new NodeRunner(host.ctx, { config: { nodeTimeoutMs: 60_000, strictEnvelope: true, ...config }, ...runnerOptions });
  runner.start();
  t.after(async () => { await runner.dispose(); });
  return { host, runner };
}

test("NodeRunner: 首次 textBlob hash 不符，同会话只修表示后成功；selectModel 不重调，usage 取累计快照不翻倍", async (t) => {
  const sequence = [
    envelopeText(makeEnvelope({ textBlob: { hash: HASH_A, bytes: 1 } })),
    envelopeText(makeEnvelope()),
  ];
  let emitted = 0;
  const { host, runner } = setup(t, { outputText: () => sequence[Math.min(emitted++, sequence.length - 1)] });
  const controller = host.services.get("sessionController");
  const originalPrompt = controller.prompt.bind(controller);
  const archiveBeforePrompt = [];
  controller.prompt = async (request, signal) => {
    archiveBeforePrompt.push(host.sessions.get(request.sessionId)?.archived === true);
    return originalPrompt(request, signal);
  };

  const outcome = await runner.execute({ campaign: makeCampaign({ lifecycle: { enabled: true } }), node: makeNode() });
  assert.equal(outcome.status, "completed");
  assert.ok(outcome.envelope, "修复后的 envelope 应被接受");
  assert.ok(outcome.text.startsWith(sequence[0]), "修复必须保留原业务正文");
  assert.ok(outcome.text.includes(sequence[1]), "修复回复应追加在原正文之后");
  assert.equal(outcome.envelope.textBlob.hash, createHash("sha256").update(outcome.text).digest("hex"));
  assert.equal(outcome.envelopeRepair.status, "succeeded");
  assert.equal(outcome.envelopeRepair.attempts, 1);
  assert.equal(outcome.envelopeRepair.modelSelectCalled, false);
  assert.equal(outcome.envelopeRepair.initialErrors[0].code, "text_blob_mismatch");
  assert.equal(outcome.envelopeRepair.rounds.length, 1);
  assert.equal(outcome.envelopeRepair.rounds[0].outcome, "valid");
  assert.deepEqual(outcome.envelopeRepair.rounds[0].usageTokens, { input: 22, output: 14 });
  assert.deepEqual(outcome.tokens, { input: 22, output: 14, cached: 4 }, "usage 只取会话累计快照，不把首轮+修复轮重复相加");
  assert.equal(host.calls.prompt.length, 2);
  assert.equal(host.calls.prompt[0].sessionId, host.calls.prompt[1].sessionId, "修复使用同一实际 session");
  assert.notEqual(host.calls.prompt[0].requestId, host.calls.prompt[1].requestId);
  assert.equal(host.calls.prompt[1].mode, "queue");
  assert.match(host.calls.prompt[1].content[0].text, /候选里的.*textBlob.*可以省略|textBlob/i);
  assert.match(host.calls.prompt[1].content[0].text, /不要调用任何工具/);
  assert.equal(host.calls.selectModel.length, 1, "同一实际 attempt 内只保留首次 selectModel");
  assert.deepEqual(archiveBeforePrompt, [false, false], "修复轮必须发生在 autoRetire 之前");
  assert.equal(host.calls.archiveSession.length, 1);
  assert.equal(host.sessions.get(host.calls.prompt[0].sessionId).archived, true);
});

test("NodeRunner: 修复保留原业务正文和结构化业务结果，textBlob 匹配最终拼接正文且不重复修复", async (t) => {
  const businessStructured = {
    schemaVersion: "business-v1",
    status: "completed",
    summary: "ORIGINAL_BUSINESS_SUMMARY_42",
    businessMarker: "ORIGINAL_BUSINESS_MARKER_42",
    evidence: [{ type: "file", ref: "orig.md", note: "原业务证据" }],
    pass: true,
  };
  const originalText = [
    "原始业务正文 ORIGINAL_BUSINESS_TEXT_42",
    "```json",
    JSON.stringify(businessStructured),
    "```",
    envelopeText(makeEnvelope({ summary: "首次错误摘要", textBlob: { hash: HASH_A, bytes: 1 } })),
  ].join("\n");
  const repairReply = envelopeText(makeEnvelope({ summary: "REPAIR_ENVELOPE_SUMMARY" }));
  const sequence = [originalText, repairReply];
  let emitted = 0;
  const { host, runner } = setup(t, { outputText: () => sequence[Math.min(emitted++, sequence.length - 1)] });

  const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.equal(outcome.envelopeRepair.status, "succeeded");
  assert.equal(outcome.envelopeRepair.attempts, 1, "拼接正文后应一次修好，不得诱发重复修补");
  assert.equal(host.calls.prompt.length, 2, "只应多一轮修复 prompt，不重复重跑业务");
  assert.equal(outcome.text, `${originalText}\n\n${repairReply}`, "原正文 + 修复回复均完整保留");
  assert.ok(outcome.allText.includes("ORIGINAL_BUSINESS_TEXT_42"));
  assert.ok(outcome.allText.includes(repairReply), "allText 也必须并入修复回复");
  assert.deepEqual(outcome.structured, businessStructured, "原业务 structured 不得被修复信封覆盖");
  assert.equal(outcome.status, "completed", "原业务状态不得被修复轮改写");
  assert.equal(outcome.envelope.summary, "REPAIR_ENVELOPE_SUMMARY");
  assert.equal(outcome.envelope.textBlob.hash, createHash("sha256").update(outcome.text).digest("hex"));
  assert.equal(outcome.envelope.textBlob.bytes, Buffer.byteLength(outcome.text, "utf8"));
  assert.deepEqual(outcome.tokens, { input: 22, output: 14, cached: 4 }, "仅取会话累计快照，拼接文本不重复计 token");
});

test("NodeRunner: 两次修复仍非法 → envelopeRepair exhausted，保留最后 errors，不抛且不给 envelope", async (t) => {
  const bad = envelopeText(makeEnvelope({ attemptId: "a0002" }));
  const { host, runner } = setup(t, { outputText: bad });
  const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.equal(outcome.envelope, null);
  assert.equal(outcome.envelopeRepair.status, "exhausted");
  assert.equal(outcome.envelopeRepair.reason, "max_repair_attempts");
  assert.equal(outcome.envelopeRepair.attempts, 2);
  assert.equal(outcome.envelopeRepair.rounds.length, 2);
  assert.deepEqual(outcome.envelopeRepair.rounds.map((round) => round.outcome), ["invalid", "invalid"]);
  assert.ok(outcome.envelopeRepair.errors.length > 0);
  assert.ok(outcome.envelopeRepair.errors.some((error) => error.code === "identity_mismatch"));
  assert.equal(host.calls.prompt.length, 3);
  assert.equal(host.calls.selectModel.length, 1);
  assert.deepEqual(outcome.tokens, { input: 33, output: 21, cached: 6 });
  assert.equal(outcome.status, "completed", "runner 只给表示修复结果；是否接受由 engine 的闸门决定");
});

test("NodeRunner: strictEnvelope=false 的纯文本缺少 envelope 不触发修复；非法候选仍可有限修复", async (t) => {
  const plain = setup(t, { outputText: "普通文本结果（无信封）" }, { strictEnvelope: false });
  const outcome = await plain.runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.envelope, null);
  assert.equal(outcome.envelopeRepair ?? null, null, "未启用 strictEnvelope 时缺信封不是需要修复的表示");
  assert.equal(plain.host.calls.prompt.length, 1, "不得偷偷多打一轮修复 prompt");

  const sequence = [envelopeText(makeEnvelope({ textBlob: { hash: HASH_A, bytes: 1 } })), envelopeText(makeEnvelope())];
  let emitted = 0;
  const invalid = setup(t, { outputText: () => sequence[Math.min(emitted++, sequence.length - 1)] }, { strictEnvelope: false });
  const repaired = await invalid.runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.equal(repaired.envelopeRepair.status, "succeeded");
  assert.equal(repaired.envelopeRepair.attempts, 1);
  assert.ok(repaired.envelope, "非 strict 下带的非法候选修复后接受");
  assert.equal(invalid.host.calls.prompt.length, 2);
});

test("NodeRunner: 修复 prompt 抛错只落 unavailable，原执行结果不抛", async (t) => {
  const bad = envelopeText(makeEnvelope({ attemptId: "a0002" }));
  const { host, runner } = setup(t, { outputText: bad });
  const controller = host.services.get("sessionController");
  const originalPrompt = controller.prompt.bind(controller);
  let promptCalls = 0;
  controller.prompt = async (request, signal) => {
    promptCalls += 1;
    if (promptCalls > 1) throw new Error("repair prompt declined");
    return originalPrompt(request, signal);
  };
  const outcome = await runner.execute({ campaign: makeCampaign(), node: makeNode() });
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.envelope, null);
  assert.equal(outcome.envelopeRepair.status, "unavailable");
  assert.equal(outcome.envelopeRepair.reason, "prompt_failed");
  assert.equal(outcome.envelopeRepair.attempts, 1);
  assert.equal(outcome.envelopeRepair.rounds[0].outcome, "prompt_error");
  assert.match(outcome.envelopeRepair.rounds[0].error, /repair prompt declined/);
});

test("NodeRunner: 修复轮无回包跨阈值只催办不中止，显式 abort 才取消并停会话", async (t) => {
  const bad = envelopeText(makeEnvelope({ attemptId: "a0002" }));
  const clock = createClock();
  const { host, runner } = setup(t, { outputText: bad }, { nodeTimeoutMs: 5_000 }, { clock });
  const controller = host.services.get("sessionController");
  const originalPrompt = controller.prompt.bind(controller);
  let promptCalls = 0;
  controller.prompt = async (request, signal) => {
    // 只有排队回合（首轮/修复）计入；闲时催办走 mode=steer，必须放行到原 prompt 才能落 host.calls.steer。
    if (request.mode === "steer") return originalPrompt(request, signal);
    promptCalls += 1;
    if (promptCalls > 1) return await new Promise(() => {}); // 遇故障宿主永不回包的修复轮
    return originalPrompt(request, signal);
  };
  const abort = new AbortController();
  const campaign = makeCampaign({ policy: { timeoutMs: 5_000 } });
  const pending = runner.execute({ campaign, node: makeNode(), signal: abort.signal });
  await until(() => promptCalls === 2, { label: "repair prompt entered" });
  let settled = false;
  pending.then(() => { settled = true; });
  clock.advance(5_000);
  await until(() => host.calls.steer.length === 1, { label: "repair idle reminder" });
  assert.equal(settled, false, "到阈值不得把修复等待判 repair_timeout");
  assert.equal(host.calls.cancel.length, 0, "催办不得停会话");
  assert.match(host.calls.steer[0].content[0].text, /【闲时催办】/);
  abort.abort();
  const outcome = await pending;
  assert.equal(outcome.status, "cancelled");
  assert.equal(outcome.stopReason, "aborted");
  assert.equal(outcome.envelope, null);
  assert.equal(outcome.envelopeRepair.status, "aborted");
  assert.equal(outcome.envelopeRepair.reason, "prompt_aborted");
  assert.equal(outcome.envelopeRepair.attempts, 1);
  assert.equal(outcome.envelopeRepair.rounds[0].outcome, "aborted");
  assert.ok(host.calls.cancel.length >= 1, "显式 abort 必须停同会话");
  assert.equal(clock.pendingCount(), 0);
});
