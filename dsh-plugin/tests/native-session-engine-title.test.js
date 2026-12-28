import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NodeRunner } from "../lib/runner.js";
import { createHost } from "./helpers/host.mjs";
import { makeEngine, baseRequest, waitFor } from "./fake-runner.mjs";

/** 真实 runner + 假宿主 + 临时 ledger 的竖直夹具。 */
function createEngineHost() {
  const host = createHost({
    actualModelSource: { provider: "openai", model: "gpt-5.5" },
  });
  host.services.delete("sandbox");
  const presets = host.services.get("permissionPresets");
  delete presets.setPreset;
  presets.set = async (session, preset) => {
    host.calls.set.push({ session, preset });
    assert.equal(session, host.sessions.get(session?.id)?.session, "permissionPresets.set 需要 live Session 对象");
    session.preset = preset;
    return { accepted: true };
  };
  presets.current = async (session) => {
    host.calls.current.push(session);
    assert.equal(session, host.sessions.get(session?.id)?.session, "permissionPresets.current 需要 live Session 对象");
    return session.preset ?? null;
  };
  const controller = host.services.get("sessionController");
  const originalResolveAgent = controller.resolveAgent.bind(controller);
  controller.resolveAgent = async (sessionId) => {
    const resolved = await originalResolveAgent(sessionId);
    const meta = host.sessions.get(sessionId);
    if (!meta) return resolved;
    if (!meta.session) meta.session = { id: sessionId, preset: null };
    return { ...resolved, agent: { ...(resolved?.agent || {}), session: meta.session } };
  };
  // 产出的 envelope 必须同时满足 unit / independent verify 的完成口径。
  host.settings.outputText = JSON.stringify({
    status: "completed",
    summary: "ok",
    evidence: [{ type: "file", ref: "evidence.md", note: "实测证据" }],
    checks: [{ name: "核对", ok: true, detail: "ok" }],
    acceptedUnitIds: ["u1"],
    pass: true,
  });
  return host;
}

test("engine：标题服务缺失只记 degraded，worker prompt、verify 与 campaign completed 均继续", async (t) => {
  const host = createEngineHost();
  host.services.delete("sessionTitle");

  const runner = new NodeRunner(host.ctx, { config: { nodeTimeoutMs: 60_000 } });
  runner.start();
  const dir = mkdtempSync(join(tmpdir(), "native-session-engine-title-"));
  const { store, engine } = makeEngine(dir, runner);
  await engine.init();
  t.after(async () => {
    await runner.dispose();
    engine.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const started = await engine.startCampaign(baseRequest({
    workspacePath: "/tmp/agent-cluster-test-ws",
    plan: {
      units: [{ title: "单件工作", prompt: "做一件事" }],
      verify: true,
      maxFixRounds: 0,
    },
    policy: { retryLimit: 0, verifierIndependentFamily: false, modelPolicy: "balanced" },
  }));
  assert.equal(started.ok, true, started.errors?.join("；"));
  const id = started.campaign.id;

  await waitFor(() => store.getCampaign(id)?.status === "completed", {
    timeoutMs: 15_000,
    label: "title service unavailable must not block worker prompt or verification",
  });

  const campaign = store.getCampaign(id);
  const unit = campaign.nodes.find((node) => node.id === "u1");
  assert.equal(campaign.status, "completed");
  assert.equal(unit.status, "completed");
  assert.equal(unit.failureCode, null);
  assert.equal(host.calls.create.length, 2, "worker 与独立 verify 各建一个宿主会话");
  assert.equal(host.calls.prompt.length, 2, "worker 与 verify 都应实际收到 prompt");
  assert.equal(host.calls.cancel.length, 0);
  assert.equal(host.calls.archiveSession.length, 0);
  for (const session of host.sessions.values()) assert.equal(session.archived, false);
  assert.ok(host.calls.set.length >= 2, "标题失败后权限 preset 仍照常设置");

  for (const node of campaign.nodes.filter((item) => item.kind === "unit" || item.kind === "verify")) {
    assert.equal(node.result.nativeSessionTitle.status, "degraded", `${node.id} outcome 应保留标题降级证据`);
    assert.equal(node.result.nativeSessionTitle.reason, "session_title_service_unavailable");
    assert.equal(node.result.nativeSessionTitle.available, false);
    assert.equal(node.nativeSessionTitle.status, "degraded", `${node.id} 当前 attempt 应记降级`);
    assert.equal(node.nativeSessionTitle.reason, "session_title_service_unavailable");
    const attempt = node.attemptRecords.at(-1);
    assert.equal(attempt.status, "completed");
    assert.equal(attempt.nativeSessionTitle.status, "degraded");
    assert.equal(attempt.nativeSessionTitle.reason, "session_title_service_unavailable");
  }
  assert.equal(unit.attemptRecords.length, 1, "标题失败不消耗重试/attempt");
  assert.equal(unit.attempts, 1);
  assert.equal(unit.result.nativeSessionTitle.counts.failed, 0);
  assert.equal(unit.result.nativeSessionTitle.counts.targets, 1);
  assert.equal(host.titleRecords.size, 0, "无 title 服务时不得伪造已写标题");

  const entries = store.listEntries(id);
  assert.equal(entries.some((entry) => entry.kind === "node.failed"), false);
  assert.equal(entries.some((entry) => entry.kind === "node.retried"), false);
  const completed = entries.filter((entry) => entry.kind === "node.completed");
  assert.equal(completed.length, 2);
  for (const entry of completed) {
    assert.equal(entry.payload.nativeSessionTitle.status, "degraded");
    assert.equal(entry.payload.nativeSessionTitle.reason, "session_title_service_unavailable");
  }
  assert.equal(entries.some((entry) => entry.kind === "campaign.completed"), true);
});
