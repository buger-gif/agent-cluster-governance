/**
 * 单节点 retry 只改该节点；不能把父 campaign 从 running 降成 planned 丢掉在飞兄弟。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  baseRequest, makeEngine, makeRunner, waitFor, withTempDir,
} from "./fake-runner.mjs";

test("retry 单节点：信封失败的节点可重交，在飞兄弟保持原 attempt 并照常入账", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-scoped-retry-");
  // canary u1 正常放量；u2 交出非法 envelope，u3 被挂起（仍在飞）。u2 只隔离当前节点。
  const runner = makeRunner({
    envelope: ({ node }) => (node.id === "u2" ? { status: "not-a-result" } : true),
    holdWhen: ({ node, attempt }) => node.id === "u3" && attempt === 1,
  });
  const { store, engine } = makeEngine(dir, runner);
  await engine.init();
  try {
    const started = await engine.startCampaign(baseRequest({
      plan: {
        units: [{ title: "一", prompt: "做一" }, { title: "二", prompt: "做二" }, { title: "三", prompt: "做三" }],
        verify: false, maxFixRounds: 0,
        topology: "mapReduce",
      },
      capacity: { execute: 2, integrate: 2, verify: 2, tool: 2 },
      policy: { maxParallel: 2 },
    }));
    assert.equal(started.ok, true, started.errors?.join("；"));
    const id = started.campaign.id;
    await waitFor(() => {
      const c = store.getCampaign(id);
      const u2 = c.nodes.find((n) => n.id === "u2");
      return u2.status === "failed" && u2.failureCode === "envelope_invalid"
        && c.nodes.find((n) => n.id === "u3").status === "running";
    }, { label: "u2 信封失败只隔离节点且 u3 仍在飞" });
    const before = store.getCampaign(id);
    const u2Before = before.nodes.find((n) => n.id === "u3");
    const failedNode = before.nodes.find((n) => n.id === "u2");
    assert.equal(failedNode.status, "failed");
    assert.equal(failedNode.failureCode, "envelope_invalid");
    assert.notEqual(before.status, "blocked", "单节点信封格式错误不得停批");

    const retry = engine.retryNode(id, "u2");
    assert.equal(retry.ok, true, retry.error);
    const afterRetry = store.getCampaign(id);
    assert.equal(afterRetry.status, "running", "有在飞兄弟时不能把整单降回 planned");
    const u2 = afterRetry.nodes.find((n) => n.id === "u3");
    assert.equal(u2.status, "running");
    assert.equal(u2.attemptId, u2Before.attemptId, "retry 不得重置兄弟 attempt");

    runner.release();
    await waitFor(() => store.getCampaign(id).nodes.find((n) => n.id === "u3").status === "completed", {
      label: "在飞 u3 的结果入账",
    });
    const settled = store.getCampaign(id).nodes.find((n) => n.id === "u3");
    assert.equal(settled.attemptId, u2Before.attemptId);
    assert.ok(settled.endedAt);
    const kindsForU3 = store.listEntries(id).filter((e) => e.payload?.nodeId === "u3").map((e) => e.kind);
    assert.ok(kindsForU3.includes("node.completed"), "u3 的完成必须落账，迟到栅栏不能丢结果");
    assert.equal(kindsForU3.filter((k) => k === "node.started").length, 1,
      "u3 不应因 u2 的单点 retry 被重跑");
  } finally {
    engine.dispose();
    cleanup();
  }
});

test("父单 blocked 时，另一个在飞节点的完成结果照样入账", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-blocked-settle-");
  const runner = makeRunner({
    holdWhen: ({ node, attempt }) => node.id === "u3" && attempt === 1,
  });
  // 模拟普通业务失败：这是 NODE_FAILED（不是可重交的信封失败），父单仍应 blocked。
  const execute = runner.execute.bind(runner);
  runner.execute = async (args) => {
    const outcome = await execute(args);
    if (args.node.id !== "u2") return outcome;
    return { ...outcome, status: "failed", error: "u2 合成业务失败", envelope: null, envelopeErrors: [] };
  };
  const { store, engine } = makeEngine(dir, runner);
  await engine.init();
  try {
    const started = await engine.startCampaign(baseRequest({
      plan: {
        units: [{ title: "一", prompt: "做一" }, { title: "二", prompt: "做二" }, { title: "三", prompt: "做三" }],
        verify: false, maxFixRounds: 0, topology: "mapReduce",
      },
      capacity: { execute: 2, integrate: 2, verify: 2, tool: 2 },
      policy: { maxParallel: 2, retryLimit: 0 },
    }));
    assert.equal(started.ok, true, started.errors?.join("；"));
    const id = started.campaign.id;
    await waitFor(() => {
      const c = store.getCampaign(id);
      return c.status === "blocked" && c.nodes.find((n) => n.id === "u3").status === "running";
    }, { label: "u2 失败停批且 u3 在飞" });
    const attempt = store.getCampaign(id).nodes.find((n) => n.id === "u3").attemptId;
    runner.release();
    await waitFor(() => store.getCampaign(id).nodes.find((n) => n.id === "u3").status === "completed", {
      label: "blocked 父单下 u3 仍结算",
    });
    const u3 = store.getCampaign(id).nodes.find((n) => n.id === "u3");
    assert.equal(u3.attemptId, attempt);
    assert.ok(store.listEntries(id).some((e) => e.kind === "node.completed" && e.payload?.nodeId === "u3"));
  } finally {
    engine.dispose();
    cleanup();
  }
});
