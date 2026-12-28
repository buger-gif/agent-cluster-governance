/**
 * fake-runner.mjs — 共享测试夹具：假执行器 + 临时账本目录 + 标准 campaign 请求。
 *
 * 不是测试文件（node --test tests/*.test.js 不会执行它），供 engine/server/tools 等
 * 测试复用；执行器只依赖 engine 的公开契约：
 *   runner.execute({ campaign, node, prompt, signal }) -> { status, sessionId, modeUsed, text, structured, tokens }
 *   runner.steerNode(sessionId, text) -> { delivery }
 *
 * 默认行为（不传新选项时）与 109 基线完全一致：文本模式、无 envelope 字段、
 * steer 永远成功。以下选项均为 opt-in：
 *   makeRunner({ envelope: true })            每个结果额外带合法 ResultEnvelope（见下）
 *   makeRunner({ envelope: {...} })           用对象覆盖 envelope 字段（如 artifacts/constraintChecks）
 *   makeRunner({ envelope: (ctx) => ({...}) }) 逐节点生成覆盖；返回 false/null 表示该节点不带
 *   makeRunner({ structured: {...} })         浅合并进默认 structured（用于强行改 verify/audit 结论）
 *   makeRunner({ structured: (ctx) => ({...}) }) 逐节点覆盖；返回 undefined 保留默认，null 清空
 *   makeRunner({ steerThrows: true|Error|(sessionId,text)=>Error }) 让 steerNode 抛错
 *
 * envelope ctx：{ campaign, node, kind, outcome, text, baseStructured, startedAt }
 * structured ctx：同 envelope ctx（envelope 字段未启用时 startedAt 仍存在）。
 * envelope 默认字段：schemaVersion/campaignId/nodeId/attemptId/executionRevision/
 * constraintRevision/status/summary/textBlob/artifacts/constraintChecks/addenda/
 * actualModel/sessionId/startedAt/endedAt；覆盖对象最后合并，可改任意字段（含负向用例）。
 * 若 engine 尚未消费 envelope：旧字段不受影响，envelope 作为额外字段供断言。
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";

export const MODEL_CATALOG = [
  // 强度（tier）只能人工标记；单能力等级也只有显式声明才有（引擎自动单单元会显式要求
  // reasoning/coding，所以假目录把这两项写成声明事实，而不是靠插件按名字推断）。
  { provider: "moonshot", model: "kimi-k3", name: "Kimi K3", tier: 3, capabilities: { reasoning: 3, coding: 3 } },
  {
    provider: "deepseek-official",
    model: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    tier: 2,
    capabilities: { reasoning: 2, coding: 3 },
  },
  { provider: "minimax", model: "minimax-m4", name: "MiniMax M4", tier: 2, capabilities: { reasoning: 2, coding: 2 } },
  // 第四个独立家族：r2/r3 验收要求 independent family（策略 verifierIndependentFamily）
  { provider: "openai", model: "gpt-5.5", name: "GPT 5.5", tier: 3, capabilities: { reasoning: 3, coding: 3 } },
];

export const RESULT_ENVELOPE_VERSION = 1;

/** 与 ledger.js 的 sha256 同算法；envelope 的 textBlob/artifact hash 统一用裸 hex。 */
export function sha256Hex(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex");
}

export function fakeCtx() {
  return { get: () => null };
}

export function jsonBlock(value) {
  return ["```json", JSON.stringify(value), "```"].join("\n");
}

/** 单元节点产出：带 evidence 的合法结果。 */
export function unitText(nodeId, summary = `${nodeId} 完成`) {
  return ["工作结论。", jsonBlock({
    status: "completed",
    summary,
    evidence: [{ type: "file", ref: `${nodeId}.md`, note: "证据" }],
    acceptedUnitIds: [],
    checks: [],
    pass: true,
  })].join("\n");
}

/** 集成节点产出。 */
export function integrateText(summary = "集成完成") {
  return ["集成结论。", jsonBlock({
    status: "completed",
    summary,
    evidence: [{ type: "file", ref: "integrate.md", note: "合并口径" }],
    acceptedUnitIds: [],
    checks: [],
    pass: true,
  })].join("\n");
}

/** 验收节点产出；可指定接受哪些单元、是否判定不通过。 */
export function verifyText(unitIds, { pass = true, checks = [{ name: "证据齐全", ok: true, detail: "核对" }] } = {}) {
  return ["逐条验收。", jsonBlock({
    status: pass ? "completed" : "failed",
    summary: pass ? "单元通过验收" : "验收未通过",
    evidence: [{ type: "file", ref: "verify.md", note: "逐条核对" }],
    acceptedUnitIds: unitIds,
    checks,
    pass,
  })].join("\n");
}

/** 审计节点产出（MissionComplete）。 */
export function auditText({ pass = true, summary = "审计通过" } = {}) {
  return ["独立审计。", jsonBlock({
    status: "completed",
    summary,
    evidence: [{ type: "file", ref: "audit.md", note: "分母核对" }],
    acceptedUnitIds: [],
    checks: [],
    pass,
  })].join("\n");
}

/**
 * 假执行器。
 * @param {object} opts
 * @param {boolean} opts.failFirst 第一个 unit 节点失败一次（用于验证 retryLimit）
 * @param {boolean} opts.hold 为 true 时所有节点先挂起，等 runner.release() 才继续
 * @param {(campaign, unitIds) => string[]} opts.accept 验收时接受的单元 id 列表
 * @param {boolean} opts.verifyPass 验收节点 pass 字段
 * @param {boolean} opts.auditPass 审计节点 pass 字段
 * @param {(node) => boolean} opts.awaitHuman 命中该谓词的节点返回 awaiting-human
 * @param {boolean} opts.withSessionEarly 模拟“会话先起来、再执行回合”
 * @param {boolean|object|Function} opts.envelope 产出 ResultEnvelope（默认关闭）
 * @param {boolean|Error|Function} opts.steerThrows 让 steerNode 抛错（默认关闭）
 * @param {object|Function} opts.structured 覆盖默认 structured（浅合并；函数可返回 null 清空）
 * @param {boolean} opts.uniqueSessions 为 true 时每个节点每次 attempt 的 sessionId 唯一（默认 false 保持基线）
 * @param {(ctx:{campaign,node,outcome,attempt,prompt})=>object} opts.teamOutcome W68 opt-in：为受管 lead 模拟
 *   outcome.team（成员/违规/用量）与 overall tokens；不传时行为与旧夹具完全一致
 * @param {(ctx:{campaign,node,attempt,unitIds,verifyCall})=>object} opts.verifyDecision 逐次 verify 的脚本化结论
 *        {pass, acceptedUnitIds, checks, tokens, failedExecution, error, sessionId}（默认沿用 verifyPass/accept）
 * @param {(ctx:{campaign,node,prompt,attempt})=>boolean} opts.holdWhen 选择性挂起某次 execute 直到 runner.release()
 */
export function makeRunner(opts = {}) {
  const {
    failFirst = false,
    hold = false,
    accept = null,
    verifyPass = true,
    auditPass = true,
    awaitHuman = null,
    withSessionEarly = false,
    envelope = false,
    steerThrows = false,
    structured = null,
    uniqueSessions = false,
    verifyDecision = null,
    holdWhen = null,
    teamOutcome = null,
  } = opts;
  const calls = [];
  const steerCalls = [];
  const held = [];
  let released = !hold;
  let holdGateClosed = false;
  let failedOnce = false;
  let verifyCalls = 0;
  // 每个节点单调的「真实会话」计数：重开 attempt 从 a0001 重新起算，但新会话 id 必须全局唯一，
  // 不能复用上一轮旧 sessionId（所以这里不按 attempts，而按该节点被实际执行的次数）。
  const nodeRuns = new Map();
  const uniqueId = (base, node) => {
    if (!uniqueSessions) return base;
    const run = (nodeRuns.get(node?.id) || 0) + 1;
    nodeRuns.set(node?.id, run);
    return `${base}-r${run}`;
  };
  const envelopeEnabled = envelope !== false && envelope !== null && envelope !== undefined && envelope !== 0;

  function baseContext(campaign, node, outcome, text, startedAt) {
    return {
      campaign,
      node,
      kind: node?.kind,
      outcome,
      text: text || "",
      baseStructured: outcome?.structured ?? null,
      startedAt,
    };
  }

  /** structured 选项：undefined 保留默认；null 清空；对象浅合并到默认之上。 */
  function resolveStructured(baseStructured, ctx) {
    if (structured === null || structured === undefined) return baseStructured;
    const value = typeof structured === "function" ? structured(ctx) : structured;
    if (value === undefined) return baseStructured;
    if (value === null) return null;
    if (typeof value !== "object" || Array.isArray(value)) {
      throw new TypeError("fake-runner structured 选项必须是对象、null 或返回对象/undefined/null 的函数");
    }
    return baseStructured ? { ...baseStructured, ...value } : { ...value };
  }

  function buildEnvelope(ctx) {
    const { campaign, node, outcome, startedAt } = ctx;
    const over = typeof envelope === "function" ? envelope(ctx) : envelope;
    if (over === false || over === null || over === undefined || over === 0) return null;
    if (over !== true && (typeof over !== "object" || Array.isArray(over))) {
      throw new TypeError("fake-runner envelope 选项必须是布尔、对象或返回对象/false 的函数");
    }
    const extra = over === true ? {} : over;
    const model = node?.model;
    const text = ctx.text || "";
    const summary = extra.summary
      ?? (ctx.baseStructured && typeof ctx.baseStructured.summary === "string" ? ctx.baseStructured.summary : null)
      ?? outcome?.error
      ?? "";
    const defaultModel = model
      ? { provider: model.provider ?? null, model: model.model ?? model.label ?? null, family: model.family ?? null }
      : { provider: "fixture", model: "fixture-model", family: "fixture" };
    const started = startedAt || new Date().toISOString();
    return {
      schemaVersion: RESULT_ENVELOPE_VERSION,
      campaignId: campaign?.id ?? null,
      nodeId: node?.id ?? null,
      attemptId: `a${String(node?.attempts || 1).padStart(4, "0")}`,
      executionRevision: campaign?.executionRevision || "er_0000000000000000",
      constraintRevision: campaign?.constraintRevision || "cr_0000000000000000",
      status: outcome?.status ?? "failed",
      summary: String(summary),
      textBlob: text ? { hash: sha256Hex(text), bytes: Buffer.byteLength(text, "utf8") } : null,
      artifacts: [],
      constraintChecks: [],
      addenda: [],
      actualModel: defaultModel,
      sessionId: outcome?.sessionId ?? node?.sessionId ?? null,
      startedAt: started,
      endedAt: new Date().toISOString(),
      ...extra,
    };
  }

  function decorate(outcome, ctx) {
    let next = outcome;
    const resolved = resolveStructured(outcome?.structured ?? null, ctx);
    if (resolved !== (outcome?.structured ?? null)) next = { ...outcome, structured: resolved };
    if (envelopeEnabled) {
      const decoratedCtx = { ...ctx, outcome: next, baseStructured: next?.structured ?? null };
      const env = buildEnvelope(decoratedCtx);
      if (env) next = { ...next, envelope: env };
    }
    return next;
  }

  async function executeOnce({ campaign, node, prompt, signal }) {
    calls.push({ campaignId: campaign.id, nodeId: node.id, kind: node.kind, attempt: node.attempts, prompt, model: node.model ? { ...node.model } : null, modelSource: node.modelSource || null });
    // 模拟“会话先起来、再执行回合”的执行器：让 engine 在节点运行中就能拿到 sessionId。
    if (withSessionEarly) node.sessionId = `sess-${node.id}-${campaign.id}`;
    const selectiveHold = !holdGateClosed && typeof holdWhen === "function"
      ? holdWhen({ campaign, node, prompt, attempt: node.attempts }) === true
      : false;
    if (!released || selectiveHold) {
      const gate = new Promise((resolve) => held.push(resolve));
      if (signal) {
        await Promise.race([
          gate,
          new Promise((resolve) => {
            if (signal.aborted) return resolve();
            signal.addEventListener("abort", resolve, { once: true });
          }),
        ]);
      } else {
        await gate;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (signal?.aborted) {
      return { status: "failed", sessionId: null, text: "", tokens: { input: 0, output: 0 }, error: "aborted" };
    }
    if (awaitHuman && awaitHuman(node)) {
      return { status: "awaiting-human", sessionId: null, text: "", tokens: { input: 0, output: 0 } };
    }
    if (failFirst && !failedOnce && node.kind === "unit") {
      failedOnce = true;
      return { status: "failed", sessionId: null, text: "", tokens: { input: 1, output: 1 }, error: "合成失败一次" };
    }
    if (node.kind === "verify") {
      const unitIds = campaign.nodes.filter((n) => n.kind === "unit").map((n) => n.id);
      verifyCalls += 1;
      const decision = typeof verifyDecision === "function"
        ? (verifyDecision({ campaign, node, attempt: node.attempts, unitIds, verifyCall: verifyCalls }) || {})
        : {};
      const sessionId = decision.sessionId || uniqueId(`sess-verify-${campaign.id}`, node);
      if (decision.failedExecution === true) {
        return {
          status: "failed",
          sessionId: decision.keepSession === true ? sessionId : null,
          modeUsed: node.sessionMode,
          text: "",
          tokens: decision.tokens || { input: 3, output: 1 },
          error: decision.error || "verifier 执行失败（fake-runner verifyDecision）",
        };
      }
      const pass = decision.pass !== undefined ? decision.pass : verifyPass;
      const accepted = decision.acceptedUnitIds !== undefined
        ? decision.acceptedUnitIds
        : (accept ? accept(campaign, unitIds) : unitIds);
      const checks = decision.checks !== undefined ? decision.checks : [{ name: "证据齐全", ok: true, detail: "核对" }];
      const text = verifyText(accepted, { pass, checks });
      // 直接构造与 verifyText 相同的 structured：当 decision.checks 的 detail 含 ``` 等字符时，
      // 仍能把原始证据交给引擎（由引擎的反馈围栏负责清洗/截断），不让夹具的 markdown 解析先失败。
      const structured = decision.structured !== undefined
        ? decision.structured
        : {
          status: pass ? "completed" : "failed",
          summary: pass ? "单元通过验收" : "验收未通过",
          evidence: [{ type: "file", ref: "verify.md", note: "逐条核对" }],
          acceptedUnitIds: accepted,
          checks,
          pass,
        };
      return {
        status: "completed",
        sessionId,
        modeUsed: node.sessionMode,
        text,
        structured,
        tokens: decision.tokens || { input: 10, output: 5 },
      };
    }
    if (node.kind === "audit") {
      const text = auditText({ pass: auditPass });
      return {
        status: "completed",
        sessionId: uniqueId(`sess-audit-${campaign.id}`, node),
        modeUsed: node.sessionMode,
        text,
        structured: JSON.parse(text.split("```json")[1].split("```")[0]),
        tokens: { input: 10, output: 5 },
      };
    }
    if (node.kind === "integrate") {
      const text = integrateText();
      return {
        status: "completed",
        sessionId: uniqueId(`sess-integrate-${campaign.id}`, node),
        modeUsed: node.sessionMode,
        text,
        structured: JSON.parse(text.split("```json")[1].split("```")[0]),
        tokens: { input: 10, output: 5 },
      };
    }
    const text = unitText(node.id);
    return {
      status: "completed",
      sessionId: uniqueId(`sess-${node.id}-${campaign.id}`, node),
      modeUsed: node.sessionMode,
      text,
      structured: JSON.parse(text.split("```json")[1].split("```")[0]),
      tokens: { input: 10, output: 5 },
    };
  }

  const runner = {
    calls,
    steerCalls,
    release() {
      released = true;
      holdGateClosed = true;
      for (const resolve of held.splice(0)) resolve();
    },
    async execute(args) {
      const startedAt = new Date().toISOString();
      let outcome = await executeOnce(args);
      if (typeof teamOutcome === "function") {
        const extra = teamOutcome({ campaign: args.campaign, node: args.node, outcome, attempt: args.node.attempts, prompt: args.prompt });
        if (extra && typeof extra === "object") outcome = { ...outcome, ...extra };
      }
      const text = outcome.text || outcome.allText || "";
      const ctx = baseContext(args.campaign, args.node, outcome, text, startedAt);
      return decorate(outcome, ctx);
    },
    async steerNode(sessionId, text) {
      steerCalls.push({ sessionId, text });
      if (steerThrows) {
        const failure = typeof steerThrows === "function" ? steerThrows(sessionId, text) : steerThrows;
        if (failure === true) throw new Error("steer 失败（fake-runner steerThrows）");
        if (failure) throw failure instanceof Error ? failure : new Error(String(failure));
      }
      return { delivery: "inline" };
    },
  };
  return runner;
}

export function makeEngine(dir, runner, config = { modelCatalog: MODEL_CATALOG }) {
  const store = new LedgerStore(dir);
  const engine = new ClusterEngine(fakeCtx(), { store, runner, config, logger: () => {} });
  return { store, engine };
}

export function withTempDir(prefix = "agent-cluster-test-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function baseRequest(over = {}) {
  return {
    objective: "整合两份审计结论",
    workspacePath: "/tmp/agent-cluster-e2e",
    owner: { sessionId: "sess-root", name: "lead" },
    singleInterface: { sessionId: "sess-root" },
    stage: "S1",
    plan: { units: [{ title: "结论一", prompt: "读 a 给结论" }, { title: "结论二", prompt: "读 b 给结论" }] },
    taskSpec: {
      uncertainty: "low",
      coupling: "independent",
      writeMode: "readOnly",
      risk: "r1",
      oracle: "machine",
      duration: "oneShot",
      shape: "homogeneous",
    },
    ...over,
  };
}

/** 轮询到 predicate 为真；测试里只用于等待异步调度状态。 */
export async function waitFor(predicate, { timeoutMs = 3000, label = "condition" } = {}) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 等待 campaign 进入终态（或暂停/待人工/值守）：优先监听 engine 事件，200ms 轮询兜底，15s 超时上限。 */
export async function settle(engine, campaignId, { timeoutMs = 15000 } = {}) {
  const terminal = ["completed", "blocked", "cancelled", "awaiting-human", "paused", "listening"];
  const read = () => {
    const c = engine.store.getCampaign(campaignId);
    return c && terminal.includes(c.status) ? c : null;
  };
  const done = read();
  if (done) return done;
  if (typeof engine.subscribe === "function") {
    let off = null;
    let timer = null;
    let poll = null;
    try {
      return await new Promise((resolve, reject) => {
        let finished = false;
        const finish = (value, error) => {
          if (finished) return;
          finished = true;
          try { if (off) off(); } catch { /* ignore */ }
          if (timer) clearTimeout(timer);
          if (poll) clearInterval(poll);
          if (value) resolve(value); else reject(error || new Error(`timed out waiting for campaign ${campaignId} settle`));
        };
        const check = () => { const c = read(); if (c) finish(c); };
        try { off = engine.subscribe(check); } catch { off = null; }
        // 事件为主，低频轮询兜底被遗漏的通知；timer 不 unref（被 await 的等待须托住事件循环）。
        poll = setInterval(check, 200);
        timer = setTimeout(() => finish(null, new Error(`timed out waiting for campaign ${campaignId} settle`)), timeoutMs);
        check();
      });
    } finally {
      try { if (off) off(); } catch { /* ignore */ }
      if (timer) clearTimeout(timer);
      if (poll) clearInterval(poll);
    }
  }
  let campaign;
  await waitFor(() => {
    campaign = read();
    return Boolean(campaign);
  }, { timeoutMs, label: `campaign ${campaignId} settle` });
  return campaign;
}
