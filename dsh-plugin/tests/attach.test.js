/**
 * attach.test.js — W41 U1「attach 纳管核心」。
 *
 * 覆盖：validateAttachRequest 各失败码与缺省、buildAdoption 投影、不可逆判定、
 * attachSession 成功/幂等/证据模式/fail-closed、影子升级、observeSubagent
 * 元数据观测与账本 hash 链、attach campaign 不进入调度。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import {
  buildAdoption,
  irreversibleReasons,
  isIrreversibleAttach,
  validateAttachRequest,
} from "../lib/attach.js";
import { MODEL_CATALOG, makeRunner } from "./fake-runner.mjs";

const HUMAN = Object.freeze({ principalId: "owner:local", kind: "human", origin: "panel", trust: "verified" });
const OWNER = Object.freeze({ principalId: "agent:sess-owner", kind: "agent", origin: "tool", trust: "host" });
const OUTSIDER = Object.freeze({ principalId: "agent:sess-other", kind: "agent", origin: "tool", trust: "host" });

function base(over = {}) {
  return {
    sessionId: "sess-live",
    objective: "纳管一个在跑的会话",
    risk: "r1",
    writeMode: "readOnly",
    stage: "S1",
    ...over,
  };
}

/** 宿主可用：agent 列表命中且会话服务显示 sitting。 */
function hostCtx({ sessionId = "sess-live", running = true, list = null } = {}) {
  return {
    get(name) {
      if (name === "agents") {
        return {
          get(id) {
            return id === sessionId || list === null
              ? { id, name: "子代理", session: { header: { cwd: "/tmp/attach-ws" } }, agentAvailable: running }
              : null;
          },
        };
      }
      if (name === "sessionController") {
        return {
          list: () => list || [{ sessionId, agentAvailable: running }],
          inspect: () => ({ id: sessionId, agentAvailable: running }),
        };
      }
      return null;
    },
  };
}

/** 宿主可用但 sessionController.list 异步返回：放大「findAttachedNode → 落盘」之间的竞态窗口。 */
function asyncHostCtx({ sessionId = "sess-live", delayMs = 10 } = {}) {
  return {
    get(name) {
      if (name === "agents") return { get: () => null };
      if (name === "sessionController") {
        return {
          list: async () => {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            return [{ sessionId, agentAvailable: true }];
          },
          inspect: () => ({ id: sessionId, agentAvailable: true }),
        };
      }
      return null;
    },
  };
}

function makeCtx(over = {}) {
  return { get: (name) => over[name] ?? null };
}

function withDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-attach-"));
  return Promise.resolve(run(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

async function withEngine(ctx, run) {
  return withDir(async (dir) => {
    const store = new LedgerStore(dir);
    const runner = makeRunner();
    const engine = new ClusterEngine(ctx, {
      store,
      runner,
      config: { modelCatalog: MODEL_CATALOG },
      logger: () => {},
    });
    await engine.init();
    return run({ engine, store, dir, runner });
  });
}

function seed(engine, over = {}) {
  const now = "2026-12-15T00:00:00.000Z";
  const campaign = {
    id: "c-seed",
    title: "既有运行中 campaign",
    objective: "既有目标",
    status: "running",
    stage: "S1",
    topology: "single",
    createdAt: now,
    updatedAt: now,
    owner: { sessionId: "sess-owner", name: "owner" },
    singleInterface: { sessionId: "sess-owner" },
    supervisor: { sessionId: "sess-owner", name: "owner" },
    nodes: [],
    units: [],
    approvals: [],
    questions: [],
    events: [],
    policy: {},
    taskSpec: { risk: "r1", writeMode: "readOnly" },
    observedSubagents: [],
    acceptance: { mode: "none" },
    ...over,
  };
  engine.store.saveCampaign(campaign, "campaign.created", {});
  return campaign;
}

// ---------------------------------------------------------------------------
// validateAttachRequest
// ---------------------------------------------------------------------------

test("attach: validateAttachRequest 缺省与规范化（units/independent/criteria/mode/labels）", () => {
  const result = validateAttachRequest(base());
  assert.equal(result.ok, true);
  assert.equal(result.mode, "attach");
  assert.deepEqual(result.acceptance, { units: 1, independentUnits: 1, criteria: [], verify: false });
  assert.deepEqual(result.labels, {});

  const custom = validateAttachRequest(base({
    acceptance: { units: 4, independentUnits: 2, criteria: [" 有结论 ", "证据齐全"], verify: true },
    mode: "evidence",
    labels: { team: "审计" },
  }));
  assert.equal(custom.ok, true);
  assert.deepEqual(custom.acceptance, { units: 4, independentUnits: 2, criteria: ["有结论", "证据齐全"], verify: true });
  assert.equal(custom.mode, "evidence");
  assert.deepEqual(custom.labels, { team: "审计" });
});

test("attach: validateAttachRequest 每个失败码都带 status/error/reason/fixHints", () => {
  const tooLongObjective = "目".repeat(501);
  const cases = [
    [base({ sessionId: "" }), "invalid_session_id"],
    [base({ sessionId: "   " }), "invalid_session_id"],
    [base({ sessionId: "sess\n1" }), "invalid_session_id"],
    [base({ objective: "" }), "invalid_objective"],
    [base({ objective: tooLongObjective }), "invalid_objective"],
    [base({ risk: undefined }), "invalid_risk"],
    [base({ risk: "rx" }), "invalid_risk"],
    [base({ writeMode: undefined }), "invalid_write_mode"],
    [base({ writeMode: "write" }), "invalid_write_mode"],
    [base({ stage: undefined }), "invalid_stage"],
    [base({ stage: "S9" }), "invalid_stage"],
    [base({ acceptance: { units: 0 } }), "invalid_acceptance"],
    [base({ acceptance: { units: 65 } }), "invalid_acceptance"],
    [base({ acceptance: { units: 1.5 } }), "invalid_acceptance"],
    [base({ acceptance: { units: 2, independentUnits: 3 } }), "invalid_acceptance"],
    [base({ acceptance: { criteria: "a" } }), "invalid_acceptance"],
    [base({ acceptance: { criteria: [""] } }), "invalid_acceptance"],
    [base({ acceptance: { criteria: ["a".repeat(501)] } }), "invalid_acceptance"],
    [base({ acceptance: { criteria: Array.from({ length: 21 }, (_, i) => `c${i}`) } }), "invalid_acceptance"],
    [base({ acceptance: { verify: "yes" } }), "invalid_acceptance"],
    [base({ mode: "run" }), "invalid_mode"],
    [base({ labels: [] }), "invalid_labels"],
    [base({ labels: { a: 1 } }), "invalid_labels"],
    [base({ labels: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, "v"])) }), "invalid_labels"],
  ];
  for (const [request, code] of cases) {
    const result = validateAttachRequest(request);
    assert.equal(result.ok, false, `${code} 应失败`);
    assert.equal(result.code, code);
    assert.equal(result.status, 400);
    assert.equal(typeof result.error, "string");
    assert.ok(result.error.length > 0);
    assert.equal(typeof result.reason, "string");
    assert.ok(Array.isArray(result.fixHints) && result.fixHints.length > 0, `${code} 需要 fixHints`);
  }
});

test("attach: 不可逆判定只看 risk r2/r3 或 stage S3/S4，并给出原因", () => {
  assert.equal(isIrreversibleAttach(base()), false);
  assert.equal(isIrreversibleAttach(base({ risk: "r2" })), true);
  assert.equal(isIrreversibleAttach(base({ risk: "r3" })), true);
  assert.equal(isIrreversibleAttach(base({ stage: "S3" })), true);
  assert.equal(isIrreversibleAttach(base({ stage: "S4" })), true);
  assert.equal(isIrreversibleAttach(base({ writeMode: "shared" })), false);
  assert.deepEqual(irreversibleReasons(base({ risk: "r3", stage: "S4" })), ["risk=r3", "stage=S4"]);
});

test("attach: buildAdoption 区分 attach/evidence 且不伪造 run", () => {
  const attach = buildAdoption({ mode: "attach", actor: OWNER, now: "2026-01-01T00:00:00.000Z", declared: base() });
  assert.deepEqual(attach.attachedBy, { kind: "agent", sessionId: "sess-owner", role: "supervisor" });
  assert.equal(attach.preAttachUngoverned, true);
  assert.equal(attach.evidenceGrade, "attached");
  assert.equal(attach.governedFrom, "2026-01-01T00:00:00.000Z");

  const evidence = buildAdoption({ mode: "evidence", actor: HUMAN, now: "2026-01-01T00:00:00.000Z", declared: {} });
  assert.equal(evidence.evidenceGrade, "evidence-only");
  assert.equal(evidence.preAttachUngoverned, true);
  assert.deepEqual(evidence.attachedBy, { kind: "human", sessionId: null, role: "supervisor" });

  // spec §3.3：cluster_run 复用同一 builder，mode=run 时是事前门禁，不是事后未治理。
  const run = buildAdoption({ mode: "run", actor: OWNER, now: "2026-01-01T00:00:00.000Z", declared: base() });
  assert.equal(run.mode, "run");
  assert.equal(run.preAttachUngoverned, false);
  assert.equal(run.evidenceGrade, "governed");
});

// ---------------------------------------------------------------------------
// attachSession
// ---------------------------------------------------------------------------

test("attach: 人类纳管 → running single campaign + adoption + 账本 hash 链", async () => {
  await withEngine(hostCtx(), async ({ engine }) => {
    const result = await engine.attachSession(base({
      acceptance: { units: 2, independentUnits: 1, criteria: ["有结论"] },
    }), HUMAN);
    assert.equal(result.ok, true);
    assert.equal(result.mode, "attach");
    assert.equal(result.nodeId, "u1");
    assert.deepEqual(result.warnings, []);
    assert.ok(result.campaignId);

    const campaign = engine.get(result.campaignId);
    assert.equal(campaign.title, "纳管一个在跑的会话");
    assert.equal(campaign.status, "running");
    assert.equal(campaign.topology, "single");
    assert.equal(campaign.taskSpec.risk, "r1");
    assert.equal(campaign.taskSpec.writeMode, "readOnly");
    assert.equal(campaign.taskSpec.stage, "S1");
    assert.equal(campaign.units.length, 1, "attach 不虚构多单元");
    assert.equal(campaign.units[0].id, "u1");
    assert.equal(campaign.nodes[0].sessionId, "sess-live");
    assert.equal(campaign.nodes[0].sessionMode, "native");
    assert.equal(campaign.nodes[0].producerSession, "sess-live");
    assert.equal(campaign.nodes[0].acceptance, "none");
    assert.equal(campaign.nodes[0].adoptedFromShadow, false);
    assert.equal(campaign.workspace.path, "/tmp/attach-ws");
    assert.equal(campaign.adoption.mode, "attach");
    assert.equal(campaign.adoption.governedFrom, campaign.adoption.attachedAt);
    assert.equal(campaign.adoption.evidenceGrade, "attached");
    assert.equal(campaign.adoption.preAttachUngoverned, true);
    assert.equal(campaign.attachVerification.verified, true);
    assert.equal(campaign.acceptance.mode, "none");
    assert.equal(campaign.acceptance.units, 2);
    assert.equal(campaign.supervisor, null, "人类纳管不伪造监工会话");

    const kinds = engine.ledger(result.campaignId).map((entry) => entry.kind);
    assert.ok(kinds.includes("campaign.created"));
    assert.ok(kinds.includes("node.adopted"));
    assert.ok(kinds.includes("campaign.adopted"));
    const entries = engine.ledger(result.campaignId);
    const created = entries.find((entry) => entry.kind === "campaign.created");
    assert.equal(created.payload.title, "纳管一个在跑的会话");
    assert.equal(created.payload.unitCount, 1);
    const nodeAdopted = entries.find((entry) => entry.kind === "node.adopted");
    assert.equal(nodeAdopted.payload.sessionMode, "native");
    assert.equal(nodeAdopted.payload.adoption.mode, "attach");
    assert.equal(nodeAdopted.payload.adoption.evidenceGrade, "attached");
    const campaignAdopted = entries.find((entry) => entry.kind === "campaign.adopted");
    assert.equal(campaignAdopted.payload.campaignId, result.campaignId);
    assert.equal(campaignAdopted.payload.adoption.mode, "attach");
    assert.deepEqual(campaignAdopted.payload.warnings, []);
    assert.equal(engine.verifyLedger().ok, true);

    const again = await engine.attachSession(base(), HUMAN);
    assert.equal(again.ok, true);
    assert.equal(again.campaignId, result.campaignId);
    assert.equal(again.nodeId, result.nodeId);
    assert.deepEqual(again.warnings, ["already_attached"]);
    assert.equal(engine.list().length, 1, "幂等不重复建 campaign");
    assert.equal(engine.ledger(result.campaignId).filter((entry) => entry.kind === "campaign.created").length, 1);
  });
});

test("attach: 同 sessionId 并发 attachSession 串行，只建一个 campaign，恰有一个 already_attached", async () => {
  await withEngine(asyncHostCtx(), async ({ engine, store }) => {
    const results = await Promise.all([
      engine.attachSession(base(), HUMAN),
      engine.attachSession(base(), HUMAN),
    ]);
    for (const result of results) {
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.mode, "attach");
      assert.equal(result.nodeId, "u1");
    }
    assert.equal(results[0].campaignId, results[1].campaignId, "两个并发请求必须指向同一 campaign");
    const warnings = results.flatMap((result) => result.warnings || []);
    assert.equal(warnings.filter((item) => item === "already_attached").length, 1, "恰有一个请求命中幂等");
    assert.equal(warnings.length, 1, "另一个请求不应带警告");

    assert.equal(engine.list().length, 1, "只建一个 campaign");
    const storedIds = [...new Set(store.listCampaigns().map((summary) => summary.id))];
    assert.deepEqual(storedIds, [results[0].campaignId]);
    // 直接扫持久化快照：store 中同 session 只附着一个 campaign、一个 node。
    const attached = store.listCampaigns()
      .map((summary) => store.getCampaign(summary.id))
      .filter((campaign) => (campaign?.nodes || []).some((node) => node.sessionId === "sess-live"));
    assert.equal(attached.length, 1, "store 中同 session 只能附着一个 campaign");
    assert.equal(
      attached[0].nodes.filter((node) => node.sessionId === "sess-live").length,
      1,
      "节点不得重复创建",
    );
    const entries = engine.ledger(results[0].campaignId);
    assert.equal(entries.filter((entry) => entry.kind === "campaign.created").length, 1);
    assert.equal(entries.filter((entry) => entry.kind === "campaign.adopted").length, 1);
    assert.equal(engine.verifyLedger().ok, true);
  });
});

test("attach: agent 可纳管自己会话；他人会话 not_owner；不存在 session_not_found", async () => {
  await withEngine(hostCtx(), async ({ engine }) => {
    const self = await engine.attachSession(base({ sessionId: "sess-owner" }), OWNER);
    assert.equal(self.ok, true);
    assert.equal(engine.get(self.campaignId).supervisor.sessionId, "sess-owner");

    const foreign = await engine.attachSession(base({ sessionId: "sess-live" }), OUTSIDER);
    assert.equal(foreign.ok, false);
    assert.equal(foreign.code, "not_owner");
    assert.equal(foreign.status, 403);
    assert.ok(foreign.fixHints.length > 0);
  });

  const emptyHost = {
    get(name) {
      if (name === "sessionController") return { list: () => [] };
      if (name === "agents") return { get: () => null };
      return null;
    },
  };
  await withEngine(emptyHost, async ({ engine }) => {
    const result = await engine.attachSession(base(), HUMAN);
    assert.equal(result.ok, false);
    assert.equal(result.code, "session_not_found");
    assert.equal(result.status, 404);
    assert.equal(engine.list().length, 0);
  });
});

test("attach: 已结束会话 attach=409，evidence=completed/evidence-only 且不进验收", async () => {
  const endedCtx = {
    get(name) {
      if (name === "sessionController") return { list: () => [{ sessionId: "sess-done", agentAvailable: false }] };
      if (name === "agents") return { get: () => null };
      return null;
    },
  };
  await withEngine(endedCtx, async ({ engine }) => {
    const refused = await engine.attachSession(base({ sessionId: "sess-done" }), HUMAN);
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "session_ended");
    assert.equal(refused.status, 409);

    const evidence = await engine.attachSession(base({ sessionId: "sess-done", mode: "evidence", risk: "r2" }), HUMAN);
    assert.equal(evidence.ok, true);
    assert.equal(evidence.mode, "evidence");
    assert.equal(evidence.evidenceGrade, "evidence-only");
    const campaign = engine.get(evidence.campaignId);
    assert.equal(campaign.status, "completed");
    assert.equal(campaign.nodes[0].status, "completed");
    assert.equal(campaign.nodes[0].acceptance, "none");
    assert.equal(campaign.acceptance.mode, "none");
    assert.equal(campaign.adoption.evidenceGrade, "evidence-only");
    assert.equal(campaign.attachVerification.verified, true);
  });
});

test("attach: 不可逆声明在无法确认 blank 时拒绝；evidence 不受限", async () => {
  await withEngine(makeCtx(), async ({ engine }) => {
    const refused = await engine.attachSession(base({ risk: "r2" }), HUMAN);
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "attach_unsupported_mode");
    assert.equal(refused.status, 422);
    assert.match(refused.reason, /r2/);
    assert.equal(engine.list().length, 0);

    const evidence = await engine.attachSession(base({ risk: "r2", mode: "evidence" }), HUMAN);
    assert.equal(evidence.ok, true);
  });
});

test("attach: evidence 只追认已结束会话，宿主明确 running 时 400 不落状态", async () => {
  const runningCtx = {
    get(name) {
      if (name === "sessionController") return { list: () => [{ sessionId: "sess-live", agentAvailable: true }] };
      if (name === "agents") return { get: () => null };
      return null;
    },
  };
  await withEngine(runningCtx, async ({ engine }) => {
    const result = await engine.attachSession(base({ mode: "evidence", risk: "r2" }), HUMAN);
    assert.equal(result.ok, false);
    assert.equal(result.code, "invalid_mode");
    assert.equal(result.status, 400);
    assert.match(result.error, /仍在运行/);
    assert.equal(engine.list().length, 0);
  });
});

test("attach: 宿主服务不可访问时降级为 attached_unverified，不伪装 session_not_found", async () => {
  await withEngine(makeCtx(), async ({ engine }) => {
    const result = await engine.attachSession(base(), HUMAN);
    assert.equal(result.ok, true);
    assert.deepEqual(result.warnings, ["attached_unverified"]);
    const campaign = engine.get(result.campaignId);
    assert.equal(campaign.attachVerification.verified, false);
    assert.equal(campaign.attachVerification.reason, "host_session_service_unavailable");
    assert.equal(campaign.adoption.mode, "attach");
  });
});

test("attach: 影子子代理升级为受治理节点并标记来源", async () => {
  await withEngine(hostCtx({ sessionId: "sub-shadow" }), async ({ engine }) => {
    seed(engine, {
      observedSubagents: [{
        subagentId: "sub-shadow",
        parentSessionId: "sess-owner",
        label: "影子",
        activity: "running",
        at: "2026-12-15T00:00:00.000Z",
        governance: "unmanaged",
      }],
    });
    const result = await engine.attachSession(base({
      sessionId: "sub-shadow",
      risk: "r0",
      stage: "S0",
    }), OWNER);
    assert.equal(result.ok, true);
    const campaign = engine.get(result.campaignId);
    assert.equal(campaign.nodes[0].adoptedFromShadow, true);

    const shadowCampaign = engine.get("c-seed");
    const entry = shadowCampaign.observedSubagents.find((item) => item.subagentId === "sub-shadow");
    assert.equal(entry.governance, "governed");
    assert.equal(entry.campaignId, result.campaignId);
    assert.equal(entry.nodeId, "u1");
    assert.ok(engine.ledger("c-seed").some((item) => item.kind === "campaign.subagent.adopted"));
    assert.equal(engine.verifyLedger().ok, true);
  });
});

test("attach: campaign 持久化后可重载，且 adoption 投影稳定", async () => {
  await withDir(async (dir) => {
    const store = new LedgerStore(dir);
    const engine = new ClusterEngine(hostCtx(), {
      store,
      runner: makeRunner(),
      config: { modelCatalog: MODEL_CATALOG },
      logger: () => {},
    });
    await engine.init();
    const result = await engine.attachSession(base(), HUMAN);
    assert.equal(result.ok, true);

    const reloadedStore = new LedgerStore(dir);
    const reloaded = new ClusterEngine(hostCtx(), {
      store: reloadedStore,
      runner: makeRunner(),
      config: { modelCatalog: MODEL_CATALOG },
      logger: () => {},
    });
    await reloaded.init();
    const campaign = reloaded.get(result.campaignId);
    assert.equal(campaign.adoption.governedFrom, result.governedFrom);
    assert.equal(campaign.nodes[0].sessionMode, "native");
    assert.equal(reloaded.verifyLedger().ok, true);
  });
});

test("attach: 已被 attach 的 campaign 不进入调度（不消耗节点尝试）", async () => {
  await withEngine(hostCtx(), async ({ engine, runner }) => {
    const result = await engine.attachSession(base(), HUMAN);
    assert.equal(result.ok, true);
    engine.schedule(engine.get(result.campaignId));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(runner.calls.length, 0);
    assert.equal(engine.get(result.campaignId).nodes[0].attempts, 0);
  });
});

// ---------------------------------------------------------------------------
// observeSubagent
// ---------------------------------------------------------------------------

test("attach: observeSubagent 只记元数据、按 parent 命中、start/end 幂等更新且落账", async () => {
  await withEngine(makeCtx(), async ({ engine }) => {
    seed(engine);
    const start = engine.observeSubagent(
      { subagentId: "sub-1", parentSessionId: "sess-owner", label: "子代理 A" },
      "start",
    );
    assert.equal(start.ok, true);
    assert.deepEqual(start.campaignIds, ["c-seed"]);
    assert.equal(start.activity, "running");

    const duplicate = engine.observeSubagent(
      { subagentId: "sub-1", parentSessionId: "sess-owner", label: "子代理 A" },
      "start",
    );
    assert.equal(duplicate.changed, 0, "无变化不重复落账");

    const end = engine.observeSubagent(
      { subagentId: "sub-1", parentSessionId: "sess-owner", success: true },
      "end",
    );
    assert.equal(end.changed, 1);
    assert.equal(end.activity, "inactive");

    const campaign = engine.get("c-seed");
    assert.equal(campaign.status, "running", "影子观测不改 campaign 状态");
    assert.equal(campaign.observedSubagents.length, 1);
    const entry = campaign.observedSubagents[0];
    assert.equal(entry.activity, "inactive");
    assert.equal(entry.governance, "unmanaged");
    assert.equal(entry.parentSessionId, "sess-owner");
    const observed = engine.ledger("c-seed").filter((item) => item.kind === "campaign.subagent.observed");
    assert.equal(observed.length, 2);
    assert.equal(engine.verifyLedger().ok, true);
  });
});

test("attach: observeSubagent 通过节点 sessionId 匹配，且上限 50 不挤掉已有影子", async () => {
  await withEngine(makeCtx(), async ({ engine }) => {
    seed(engine, {
      supervisor: { sessionId: "sess-other" },
      owner: { sessionId: "sess-other" },
      singleInterface: { sessionId: "sess-other" },
      nodes: [{ id: "u1", kind: "unit", status: "running", sessionId: "sess-node" }],
    });
    for (let i = 0; i < 55; i += 1) {
      engine.observeSubagent({ subagentId: `sub-${i}`, parentSessionId: "sess-node" }, "start");
    }
    let campaign = engine.get("c-seed");
    assert.equal(campaign.observedSubagents.length, 50);
    assert.equal(campaign.observedSubagents[0].subagentId, "sub-0");

    const result = engine.observeSubagent({ subagentId: "sub-late", parentSessionId: "sess-node" }, "start");
    assert.equal(result.changed, 0, "满 50 后丢弃新影子");
    campaign = engine.get("c-seed");
    assert.equal(campaign.observedSubagents.some((item) => item.subagentId === "sub-late"), false);
  });
});
