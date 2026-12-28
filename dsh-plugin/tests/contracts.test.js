import assert from "node:assert/strict";
import test from "node:test";
import {
  acceptedUnit,
  assessStageGate,
  assignmentValid,
  BLOCK_CODES,
  BLOCK_CODE_SET,
  buildProfile,
  defaultPermission,
  effectiveK,
  evidenceComplete,
  grantCovers,
  isHighRisk,
  missionComplete,
  modelEligible,
  normalizeModelNeed,
  normalizePermission,
  normalizeBlocked,
  normalizeTaskSpec,
  PERMISSIONS,
  TIER_UNMARKED_REASON,
  topologyFor,
  validateProfile,
} from "../lib/contracts.js";
import {
  assertEffectiveK,
  CAMPAIGN_STATUSES,
  isKnownCampaignStatus,
  isKnownNodeStatus,
  isTerminalStatus,
  NODE_STATUSES,
  normalizeAutonomy,
  normalizePolicy,
  normalizePriority,
  normalizeUsage,
  PolicyError,
  POLICY_DEFAULTS,
  POLICY_LIMITS,
  PRIORITIES,
  PRIORITY_RANK,
  priorityRank,
  riskDisposition,
  TERMINAL_STATUSES,
} from "../lib/contracts.js";

test("normalizeTaskSpec: 真实分母与 fail-closed", () => {
  const zero = normalizeTaskSpec({ units: 0 });
  assert.equal(zero.ok, false);
  assert.ok(zero.errors.some((e) => e.includes("units")));

  const over = normalizeTaskSpec({ units: 2, independentUnits: 3 });
  assert.equal(over.ok, false);
  assert.ok(over.errors.some((e) => e.includes("independentUnits")));

  const unknown = normalizeTaskSpec({ risk: "r9" });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.errors.some((e) => e.includes("unknown risk")));

  const past = normalizeTaskSpec({ hardDeadline: "2020-01-01T00:00:00Z" });
  assert.equal(past.ok, false);
  assert.ok(past.errors.some((e) => e.includes("past")));

  const good = normalizeTaskSpec({ units: 3, independentUnits: 3 });
  assert.equal(good.ok, true);
  assert.equal(good.spec.units, 3);
});

test("topologyFor: 判定顺序本身就是规则", () => {
  assert.equal(topologyFor({ risk: "r3" }), "serialWorkflow");
  assert.equal(topologyFor({ risk: "r1", duration: "continuous" }), "eventDriven");
  assert.equal(topologyFor({ risk: "r1", writeMode: "shared" }), "smallCell");
  assert.equal(topologyFor({ risk: "r1", coupling: "reciprocal" }), "smallCell");
  assert.equal(topologyFor({ risk: "r1", coupling: "producerConsumer" }), "serialWorkflow");
  assert.equal(topologyFor({ risk: "r1", oracle: "machine", uncertainty: "low" }), "deterministic");
  assert.equal(topologyFor({ risk: "r1", uncertainty: "high", shape: "homogeneous", independentUnits: 3 }), "mapReduce");
  assert.equal(topologyFor({ risk: "r1", uncertainty: "high", shape: "heterogeneous", independentUnits: 3 }), "dynamicDAG");
  assert.equal(topologyFor({ risk: "r1", independentUnits: 1 }), "single");
});

test("effectiveK: 四项容量取最小，缺项即 0", () => {
  assert.equal(effectiveK({ execute: 4, integrate: 2, verify: 3, tool: 5 }), 2);
  assert.equal(effectiveK({ execute: 4, integrate: 0, verify: 3, tool: 5 }), 0);
  assert.equal(effectiveK({}), 0);
});

test("modelEligible: 上下文/工具/能力/并行逐条硬过滤", () => {
  const need = normalizeModelNeed({
    requirements: [{ capability: "reasoning", level: 2 }],
    context: 64000,
    requiresTools: true,
  }).need;
  assert.equal(need.context, 64000);
  const model = { available: true, contextWindow: 32000, toolAllowed: true, capabilities: { reasoning: 3 } };
  const bad = modelEligible(model, need);
  assert.equal(bad.ok, false);
  assert.ok(bad.reasons.some((r) => r.includes("context")));
  assert.equal(modelEligible({ ...model, contextWindow: 128000 }, need).ok, true);
  assert.equal(modelEligible({ ...model, contextWindow: 128000, capabilities: { reasoning: 1 } }, need).ok, false);
  assert.equal(modelEligible({ ...model, contextWindow: 128000, available: false }, need).ok, false);
});

test("modelEligible: need.tier 硬过滤（未标记 / 强度不足），无门槛时不误杀", () => {
  const need = normalizeModelNeed({ tier: 2, context: 32000 }).need;
  assert.equal(need.tier, 2);
  const base = {
    provider: "x", model: "m", available: true, toolAllowed: true,
    contextWindow: 128000, capabilities: {},
  };
  const unmarked = modelEligible(base, need);
  assert.equal(unmarked.ok, false);
  assert.ok(unmarked.reasons.includes(TIER_UNMARKED_REASON));
  const weak = modelEligible({ ...base, tier: 1 }, need);
  assert.equal(weak.ok, false);
  assert.ok(weak.reasons.some((r) => r.includes("强度 1 < 要求 2")));
  assert.equal(modelEligible({ ...base, tier: 2 }, need).ok, true);
  assert.equal(modelEligible({ ...base, tier: 3 }, need).ok, true);

  const noTierNeed = normalizeModelNeed({ context: 32000 }).need;
  assert.equal(noTierNeed.tier, null);
  assert.equal(modelEligible(base, noTierNeed).ok, true, "没有强度门槛时未标记模型不被误杀");

  const bad = normalizeModelNeed({ tier: 5 });
  assert.equal(bad.ok, false);
  assert.equal(bad.need.tier, null);
  assert.ok(bad.errors.some((e) => e.includes("model need tier")));
});

test("buildProfile: r3 强制串行 + 人类审批，shared 写需要防护", () => {
  const r3 = normalizeTaskSpec({ risk: "r3", writeMode: "partitioned", units: 2, independentUnits: 2 }).spec;
  const cap = { execute: 3, integrate: 2, verify: 2, tool: 3 };
  const built = buildProfile(r3, cap);
  assert.equal(built.ok, true);
  assert.equal(built.profile.topology, "serialWorkflow");
  assert.equal(built.profile.concurrency, 1);
  assert.equal(built.profile.approval, "human");

  const shared = normalizeTaskSpec({ writeMode: "shared", units: 2, independentUnits: 2 }).spec;
  const sharedProfile = buildProfile(shared, cap);
  assert.equal(sharedProfile.ok, false);
  assert.ok(sharedProfile.errors.some((e) => e.includes("shared write")));

  const r2auto = normalizeTaskSpec({ risk: "r2" }).spec;
  const profile = { ...buildProfile(r2auto, cap).profile, approval: "automatic" };
  assert.ok(validateProfile(profile, r2auto, cap).some((e) => e.includes("r2")));
});

test("assignmentValid: 验收会话必须独立，要求时模型族也要独立", () => {
  assert.equal(assignmentValid({ producer: { sessionId: "s1", family: "a" }, verifier: { sessionId: "s1", family: "b" } }).ok, false);
  const needFamily = assignmentValid({
    producer: { sessionId: "s1", family: "a" },
    verifier: { sessionId: "s2", family: "a" },
    requiresIndependentFamily: true,
  });
  assert.equal(needFamily.ok, false);
  assert.equal(assignmentValid({ producer: { sessionId: "s1", family: "a" }, verifier: { sessionId: "s2", family: "b" }, requiresIndependentFamily: true }).ok, true);
});

test("acceptedUnit / missionComplete / evidenceComplete: unknown 不算通过", () => {
  const unit = { id: "u1", status: "accepted", producerEnded: true, verified: true, validated: true, evidenceComplete: true };
  assert.equal(acceptedUnit(unit).ok, true);
  assert.equal(acceptedUnit({ ...unit, status: "submitted" }).ok, false);

  const campaign = { units: [unit] };
  assert.equal(missionComplete(campaign).ok, true);
  assert.equal(missionComplete({ units: [] }).ok, false);
  assert.equal(missionComplete({ units: [{ ...unit, status: "running" }] }).ok, false);
  assert.equal(missionComplete({ units: [{ ...unit, deferred: true, deferredBy: "human" }] }).ok, true);

  const node = { sessionId: "s", endedAt: "t", result: { summary: "有摘要", hash: "h" } };
  assert.equal(evidenceComplete(node), true);
  assert.equal(evidenceComplete({ ...node, result: { summary: "" } }), false);
});

test("missionComplete: lead-self/verify:false 只算未验证，绝不构成通过（含伪造 accepted 的旧快照）", () => {
  // 引擎在节点完成时写的是 submitted（accepted 只属于独立验收通过）；
  // verify:false 是监工自验，不产生独立验收，任何单元状态都不得收口。
  const unit = { id: "u1", status: "submitted", producerEnded: true, evidenceComplete: true, verified: false, validated: false };
  const campaign = { verification: { mode: "lead-self" }, units: [unit], nodes: [] };
  const result = missionComplete(campaign);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "verification_lead_self_unverified");
  assert.equal(result.verificationMode, "lead-self");
  assert.equal(result.independent, false);
  assert.deepEqual(result.missing, ["u1"]);
  for (const status of ["running", "completed", "submitted"]) {
    assert.equal(missionComplete({ ...campaign, units: [{ ...unit, status }] }).ok, false, status);
  }
  // 即便旧快照被伪造成 accepted 五条件齐全，lead-self 仍不能当成独立验收通过。
  const forged = { ...unit, status: "accepted", verified: true, validated: true, producerEnded: true, evidenceComplete: true };
  assert.equal(missionComplete({ ...campaign, units: [forged] }).ok, false);
  assert.equal(missionComplete({ ...campaign, units: [{ ...unit, evidenceComplete: false }] }).ok, false);
  // 无 verification.mode 的旧快照按 plan.verify=false 同样未验证。
  assert.equal(missionComplete({ units: [forged], nodes: [], plan: { verify: false } }).ok, false);
  assert.equal(missionComplete({ units: [unit], nodes: [], plan: { verify: false } }).ok, false);
  // 独立验收通过才通过（不受旧快照字段影响）。
  assert.equal(missionComplete({ units: [forged], nodes: [], verification: { mode: "independent" } }).ok, true);
});

test("assessStageGate: 写操作按阶段放行，r3 必须 S4", () => {
  const spec = normalizeTaskSpec({ writeMode: "partitioned", risk: "r1" }).spec;
  assert.equal(assessStageGate("S1", spec).ok, false);
  assert.equal(assessStageGate("S2", spec).ok, true);
  const r3 = normalizeTaskSpec({ writeMode: "partitioned", risk: "r3" }).spec;
  assert.equal(assessStageGate("S3", r3, { approvalForR3: true }).ok, false);
  assert.equal(assessStageGate("S4", r3, { approvalForR3: true }).ok, true);
  assert.equal(assessStageGate("S2", normalizeTaskSpec({ risk: "r2", writeMode: "partitioned" }).spec).ok, false);
});

test("grantCovers: 动作/范围/输入/策略版本/风险/到期全绑定", () => {
  const grant = {
    action: "write",
    scope: "src/",
    inputHash: "abc",
    policyVersion: "v1",
    risk: "r2",
    expiresAt: Date.now() + 60000,
  };
  const request = { action: "write", scope: "src/", inputHash: "abc", risk: "r2" };
  assert.equal(grantCovers(grant, request, "v1"), true);
  assert.equal(grantCovers(grant, request, "v2"), false);
  assert.equal(grantCovers(grant, { ...request, inputHash: "x" }, "v1"), false);
  assert.equal(grantCovers({ ...grant, expiresAt: 1 }, request, "v1"), false);
  assert.equal(grantCovers({ ...grant, risk: "r1" }, request, "v1"), false);
  assert.equal(isHighRisk("r2"), true);
  assert.equal(isHighRisk("r1"), false);
});

/* ==========================================================================
 * A8：PolicySchema v3 fail-closed 与状态常量（纯新增，不改旧断言）
 * ======================================================================== */

function policyErrorFrom(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return null;
}

test("A8 兼容：旧 normalizeAutonomy/grantCovers/effectiveK 语义保持不变", () => {
  // 旧 normalizeAutonomy 仍按 fallback 回退（B6 的严格路径才走 normalizePolicy）。
  assert.equal(normalizeAutonomy("bogus"), "auto");
  assert.equal(normalizeAutonomy("bogus", "strict"), "strict");
  assert.equal(normalizeAutonomy("guided"), "guided");
  assert.equal(normalizeAutonomy(undefined), "auto");

  // 旧 grantCovers 仍是三参语义。
  const grant = {
    action: "write",
    scope: "src/",
    inputHash: "abc",
    policyVersion: "v1",
    risk: "r2",
    expiresAt: Date.now() + 60000,
  };
  const request = { action: "write", scope: "src/", inputHash: "abc", risk: "r2" };
  assert.equal(grantCovers(grant, request, "v1"), true);
  assert.equal(grantCovers(grant, request, "v2"), false);
  assert.equal(grantCovers(grant, request), false);

  // 旧 effectiveK 缺项仍返回 0；严格入口是新增 assertEffectiveK。
  assert.equal(effectiveK({ execute: 3, integrate: 2, verify: 2, tool: 4 }), 2);
  assert.equal(effectiveK({ execute: 3 }), 0);
});

test("POLICY_LIMITS: 边界表完整、枚举正确且深度冻结", () => {
  assert.deepEqual({ ...POLICY_LIMITS.maxParallel }, { min: 1, max: 64 });
  assert.deepEqual({ ...POLICY_LIMITS.concurrency }, { min: 1, max: 64 });
  assert.deepEqual({ ...POLICY_LIMITS.retryLimit }, { min: 0, max: 10 });
  assert.deepEqual({ ...POLICY_LIMITS.nodeTimeoutMs }, { min: 0, max: 86_400_000 });
  assert.deepEqual({ ...POLICY_LIMITS.noProgressMs }, { min: 60_000, max: 86_400_000 });
  assert.deepEqual({ ...POLICY_LIMITS.reportIntervalMs }, { min: 60_000, max: 86_400_000 });
  assert.deepEqual({ ...POLICY_LIMITS.stallLimit }, { min: 1, max: 10 });
  assert.deepEqual({ ...POLICY_LIMITS.retentionDays }, { min: 0, max: 3650 });
  assert.deepEqual({ ...POLICY_LIMITS.questionTimeoutMs }, { min: 60_000, max: 604_800_000 });
  assert.equal(POLICY_LIMITS.canary.type, "boolean");
  assert.equal(POLICY_LIMITS.autonomy.type, "enum");
  assert.deepEqual([...POLICY_LIMITS.autonomy.values], ["auto", "guided", "strict"]);
  assert.equal(POLICY_LIMITS.timeoutMs.legacyAlias, "nodeTimeoutMs");
  assert.ok(Object.isFrozen(POLICY_LIMITS));
  assert.ok(Object.isFrozen(POLICY_LIMITS.maxParallel));
  assert.throws(() => { POLICY_LIMITS.maxParallel.min = 0; }, TypeError);
});

test("POLICY_DEFAULTS: 安全默认值与 spec 0003 一致且冻结", () => {
  assert.equal(POLICY_DEFAULTS.maxParallel, 2);
  assert.equal(POLICY_DEFAULTS.retryLimit, 1);
  assert.equal(POLICY_DEFAULTS.nodeTimeoutMs, 0);
  assert.equal(POLICY_DEFAULTS.noProgressMs, 600_000);
  assert.equal(POLICY_DEFAULTS.reportIntervalMs, 600_000);
  assert.equal(POLICY_DEFAULTS.stallLimit, 2);
  assert.equal(POLICY_DEFAULTS.retentionDays, 30);
  assert.equal(POLICY_DEFAULTS.questionTimeoutMs, 172_800_000);
  assert.equal(POLICY_DEFAULTS.canary, true);
  assert.equal(POLICY_DEFAULTS.autonomy, "auto");
  assert.ok(Object.isFrozen(POLICY_DEFAULTS));
});

test("normalizePolicy: 空输入补默认值、幂等且返回冻结对象", () => {
  const policy = normalizePolicy();
  assert.deepEqual(policy, POLICY_DEFAULTS);
  assert.ok(Object.isFrozen(policy));
  assert.throws(() => { policy.maxParallel = 99; }, TypeError);
  assert.deepEqual(normalizePolicy(policy), policy);
  assert.deepEqual(normalizePolicy(undefined), policy);
  assert.deepEqual(normalizePolicy(null), policy);
  assert.equal(policy.queueTimeoutMs, 600_000, "queueTimeoutMs 缺省 10 分钟");
  assert.equal(normalizePolicy({ queueTimeoutMs: 60_000 }).queueTimeoutMs, 60_000, "queueTimeoutMs 可按 campaign 覆盖");
});

test("normalizePolicy: 未知字段明确拒绝（含 __proto__ 注入）", () => {
  const error = policyErrorFrom(() => normalizePolicy({ maxParallel: 2, surprise: true }));
  assert.ok(error instanceof PolicyError);
  assert.equal(error.code, "invalid_policy");
  assert.equal(error.status, 422);
  assert.ok(error.details.some((d) => d.field === "surprise" && d.reason.includes("unknown")));

  const injected = JSON.parse('{"maxParallel":2,"__proto__":{"polluted":true}}');
  assert.throws(() => normalizePolicy(injected), PolicyError);
  assert.equal({}.polluted, undefined);
});

test("normalizePolicy: NaN/Infinity/小数/字符串/布尔/对象一律拒绝", () => {
  for (const value of [NaN, Infinity, -Infinity, 2.5, "2", true, null, undefined, [], {}]) {
    assert.throws(() => normalizePolicy({ maxParallel: value }), PolicyError, `maxParallel=${String(value)}`);
  }
});

test("normalizePolicy: 负数与超大值按字段边界拒绝", () => {
  for (const bad of [0, -1, 65, 1000]) {
    assert.throws(() => normalizePolicy({ maxParallel: bad }), PolicyError, `maxParallel=${bad}`);
  }
  for (const bad of [0, -1, 65]) {
    assert.throws(() => normalizePolicy({ concurrency: bad }), PolicyError, `concurrency=${bad}`);
  }
  for (const bad of [-1, 11, 99]) {
    assert.throws(() => normalizePolicy({ retryLimit: bad }), PolicyError, `retryLimit=${bad}`);
  }
  assert.throws(() => normalizePolicy({ retentionDays: -1 }), PolicyError);
  assert.throws(() => normalizePolicy({ retentionDays: 3651 }), PolicyError);
  assert.throws(() => normalizePolicy({ nodeTimeoutMs: -1 }), PolicyError);
  assert.throws(() => normalizePolicy({ nodeTimeoutMs: 86_400_001 }), PolicyError);
  assert.throws(() => normalizePolicy({ noProgressMs: 59_999 }), PolicyError);
  assert.throws(() => normalizePolicy({ noProgressMs: 86_400_001 }), PolicyError);
  assert.throws(() => normalizePolicy({ reportIntervalMs: 59_999 }), PolicyError);
  assert.throws(() => normalizePolicy({ reportIntervalMs: 86_400_001 }), PolicyError);
  assert.throws(() => normalizePolicy({ stallLimit: 0 }), PolicyError);
  assert.throws(() => normalizePolicy({ stallLimit: 11 }), PolicyError);
  assert.throws(() => normalizePolicy({ questionTimeoutMs: 59_999 }), PolicyError);
  assert.throws(() => normalizePolicy({ questionTimeoutMs: 604_800_001 }), PolicyError);
});

test("normalizePolicy: 闭区间边界值本身合法", () => {
  assert.equal(normalizePolicy({ maxParallel: 1 }).maxParallel, 1);
  assert.equal(normalizePolicy({ maxParallel: 64 }).maxParallel, 64);
  assert.equal(normalizePolicy({ concurrency: 64 }).concurrency, 64);
  assert.equal(normalizePolicy({ retryLimit: 0 }).retryLimit, 0);
  assert.equal(normalizePolicy({ retryLimit: 10 }).retryLimit, 10);
  assert.equal(normalizePolicy({ retentionDays: 0 }).retentionDays, 0);
  assert.equal(normalizePolicy({ retentionDays: 3650 }).retentionDays, 3650);
  assert.equal(normalizePolicy({ nodeTimeoutMs: 0 }).nodeTimeoutMs, 0);
  assert.equal(normalizePolicy({ nodeTimeoutMs: 86_400_000 }).nodeTimeoutMs, 86_400_000);
  assert.equal(normalizePolicy({ noProgressMs: 60_000 }).noProgressMs, 60_000);
  assert.equal(normalizePolicy({ reportIntervalMs: 86_400_000 }).reportIntervalMs, 86_400_000);
  assert.equal(normalizePolicy({ stallLimit: 10 }).stallLimit, 10);
  assert.equal(normalizePolicy({ questionTimeoutMs: 604_800_000 }).questionTimeoutMs, 604_800_000);
});

test("normalizePolicy: 非法 autonomy 抛 PolicyError，绝不回退 auto", () => {
  for (const bad of ["fast", "", "AUTO", "strict ", null, 1, false]) {
    const error = policyErrorFrom(() => normalizePolicy({ autonomy: bad }));
    assert.ok(error instanceof PolicyError, `autonomy=${String(bad)} 应拒绝`);
    assert.ok(error.details.some((d) => d.field === "autonomy"));
  }
  assert.equal(normalizePolicy({ autonomy: "guided" }).autonomy, "guided");
  assert.equal(normalizePolicy({ autonomy: "strict" }).autonomy, "strict");
  // 对照：旧宽松函数仍回退 auto，新函数拒绝——两条语义并存且互不改写。
  assert.equal(normalizeAutonomy("fast"), "auto");
});

test("normalizePolicy: canary 与旧枚举/布尔字段类型校验", () => {
  assert.throws(() => normalizePolicy({ canary: "yes" }), PolicyError);
  assert.throws(() => normalizePolicy({ canary: 1 }), PolicyError);
  assert.equal(normalizePolicy({ canary: false }).canary, false);
  assert.throws(() => normalizePolicy({ modelPolicy: "best" }), PolicyError);
  assert.equal(normalizePolicy({ modelPolicy: "quality-first" }).modelPolicy, "quality-first");
  assert.throws(() => normalizePolicy({ nodeMode: "process" }), PolicyError);
  assert.equal(normalizePolicy({ nodeMode: "subagent" }).nodeMode, "subagent");
  assert.throws(() => normalizePolicy({ attention: "silent" }), PolicyError);
  assert.equal(normalizePolicy({ attention: "decision" }).attention, "decision");
  assert.throws(() => normalizePolicy({ verifierIndependentFamily: "true" }), PolicyError);
  assert.throws(() => normalizePolicy({ allowCreateWorkspace: 1 }), PolicyError);
});

test("normalizePolicy: 旧 timeoutMs 别名映射、镜像与冲突拒绝", () => {
  const onlyAlias = normalizePolicy({ timeoutMs: 1_200_000 });
  assert.equal(onlyAlias.nodeTimeoutMs, 1_200_000);
  assert.equal(onlyAlias.timeoutMs, 1_200_000);

  const onlyCanonical = normalizePolicy({ nodeTimeoutMs: 5_000 });
  assert.equal(onlyCanonical.timeoutMs, 5_000);

  const conflict = policyErrorFrom(() => normalizePolicy({ timeoutMs: 1_000, nodeTimeoutMs: 2_000 }));
  assert.ok(conflict instanceof PolicyError);
  assert.ok(conflict.details.some((d) => d.field === "timeoutMs" && d.reason.includes("equal")));
  assert.equal(normalizePolicy({ timeoutMs: 1_000, nodeTimeoutMs: 1_000 }).nodeTimeoutMs, 1_000);
  assert.throws(() => normalizePolicy({ timeoutMs: 86_400_001 }), PolicyError);
  assert.throws(() => normalizePolicy({ timeoutMs: -1 }), PolicyError);
});

test("normalizePolicy: 可直接吃下 planner.DEFAULT_POLICY 的旧字段集", () => {
  const legacyPolicy = {
    maxParallel: 2,
    canary: true,
    retryLimit: 1,
    modelPolicy: "balanced",
    nodeMode: "session",
    timeoutMs: 1_200_000,
    attention: "dashboard",
    verifierIndependentFamily: true,
    allowCreateWorkspace: true,
    autonomy: "auto",
    questionTimeoutMs: 172_800_000,
    noProgressMs: 600_000,
    reportIntervalMs: 1_800_000,
    stallLimit: 2,
  };
  const normalized = normalizePolicy(legacyPolicy);
  assert.equal(normalized.nodeTimeoutMs, 1_200_000);
  assert.equal(normalized.timeoutMs, 1_200_000);
  assert.equal(normalized.autonomy, "auto");
  assert.equal(normalized.retentionDays, 30);
  assert.equal(normalized.concurrency, 2);
});

test("normalizePolicy: 非普通对象输入拒绝，null/undefined 退默认", () => {
  assert.throws(() => normalizePolicy([]), PolicyError);
  assert.throws(() => normalizePolicy("policy"), PolicyError);
  assert.throws(() => normalizePolicy(7), PolicyError);
  assert.throws(() => normalizePolicy(() => {}), PolicyError);
  assert.throws(() => normalizePolicy(new Date()), PolicyError);
  const bare = Object.create(null);
  bare.maxParallel = 3;
  assert.equal(normalizePolicy(bare).maxParallel, 3);
  assert.equal(normalizePolicy(null).maxParallel, 2);
});

test("PolicyError: code/status/details 形状稳定且只读", () => {
  const error = policyErrorFrom(() => normalizePolicy({ maxParallel: 0, retryLimit: 99, autonomy: "x" }));
  assert.ok(error instanceof Error);
  assert.equal(error.name, "PolicyError");
  assert.equal(error.code, "invalid_policy");
  assert.equal(error.status, 422);
  assert.equal(error.details.length, 3);
  assert.ok(Object.isFrozen(error.details));
  assert.ok(error.details.every((d) => typeof d.field === "string" && typeof d.reason === "string"));
  assert.ok(error.message.includes("maxParallel"));
});

test("assertEffectiveK: 四项取最小，非法/0/负/NaN 抛错", () => {
  assert.equal(assertEffectiveK({ execute: 4, integrate: 2, verify: 3, tool: 5 }), 2);
  assert.equal(assertEffectiveK({ execute: 2, integrate: 2, verify: 2, tool: 2, extra: 9 }), 2);
  for (const capacity of [
    { execute: 0, integrate: 2, verify: 2, tool: 2 },
    { execute: -1, integrate: 2, verify: 2, tool: 2 },
    { execute: 2, integrate: NaN, verify: 2, tool: 2 },
    { execute: 2, integrate: 2, verify: 2.5, tool: 2 },
    { execute: 2, integrate: 2, verify: 2, tool: "4" },
    { execute: 2 },
    {},
    null,
    [],
  ]) {
    assert.throws(() => assertEffectiveK(capacity), PolicyError, JSON.stringify(capacity));
  }
});

test("normalizeUsage: 非法值记 0 但标注 unknown，不伪造真实 0", () => {
  assert.deepEqual(
    normalizeUsage({ input: 10, output: 5 }),
    { input: 10, output: 5, unknown: false, unknownFields: [] },
  );
  const negative = normalizeUsage({ input: -1, output: 5 });
  assert.equal(negative.input, 0);
  assert.equal(negative.output, 5);
  assert.equal(negative.unknown, true);
  assert.deepEqual([...negative.unknownFields], ["input"]);

  const malformed = normalizeUsage({ input: "10", output: 2.5 });
  assert.equal(malformed.input, 0);
  assert.equal(malformed.output, 0);
  assert.equal(malformed.unknown, true);
  assert.deepEqual([...malformed.unknownFields], ["input", "output"]);

  assert.equal(normalizeUsage({ input: 0, output: 0 }).unknown, false);
  assert.equal(normalizeUsage().unknown, true);
  assert.equal(normalizeUsage(null).unknown, true);
  assert.equal(normalizeUsage({ input: Infinity, output: 1 }).unknown, true);
  assert.ok(Object.isFrozen(normalizeUsage({ input: 1, output: 2 })));
});

test("状态常量: 终态、campaign/node 状态判定与冻结", () => {
  assert.deepEqual([...TERMINAL_STATUSES], ["completed", "cancelled"]);
  assert.equal(isTerminalStatus("completed"), true);
  assert.equal(isTerminalStatus("cancelled"), true);
  for (const status of ["running", "blocked", "paused", "deferred", "planning", "", null, undefined, 0]) {
    assert.equal(isTerminalStatus(status), false);
  }
  for (const status of CAMPAIGN_STATUSES) assert.equal(isKnownCampaignStatus(status), true);
  for (const status of NODE_STATUSES) assert.equal(isKnownNodeStatus(status), true);
  assert.equal(isKnownCampaignStatus("done"), false);
  assert.equal(isKnownCampaignStatus(undefined), false);
  assert.equal(isKnownNodeStatus("planned"), false);
  assert.ok(CAMPAIGN_STATUSES.includes("deferred"));
  assert.ok(NODE_STATUSES.includes("completed"));
  assert.ok(Object.isFrozen(TERMINAL_STATUSES));
  assert.ok(Object.isFrozen(CAMPAIGN_STATUSES));
  assert.ok(Object.isFrozen(NODE_STATUSES));
  assert.throws(() => { CAMPAIGN_STATUSES.push("x"); }, TypeError);
});

test("0012 P0: delivered 是非终态 campaign 状态，仍可验收", () => {
  assert.ok(CAMPAIGN_STATUSES.includes("delivered"));
  assert.equal(isKnownCampaignStatus("delivered"), true);
  assert.equal(isTerminalStatus("delivered"), false);
  assert.equal(isTerminalStatus("completed"), true);
  assert.equal(isTerminalStatus("cancelled"), true);
});

test("0012 P0: priority 枚举与 duty 队列同序，未知值不猜", () => {
  assert.deepEqual([...PRIORITIES], [
    "human", "approval", "p0", "recovery", "replan", "verify", "report", "cadence", "goal",
  ]);
  assert.deepEqual([...PRIORITIES].map((item) => PRIORITY_RANK[item]), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(priorityRank("human"), 0);
  assert.equal(priorityRank("goal"), 8);
  assert.equal(priorityRank("future"), -1, "未知优先级返回 -1，由调用方 fail-closed");
  assert.equal(normalizePriority(undefined), "report");
  assert.equal(normalizePriority("p0"), "p0");
  assert.equal(normalizePriority("future"), null);
});

test("0012 P0: r2/r3 缺省 defer，项目负责人不得自签；只有 strict 才显式询问", () => {
  assert.equal(riskDisposition("r2", "auto"), "defer");
  assert.equal(riskDisposition("r3", "auto"), "defer");
  assert.equal(riskDisposition("r2", "guided"), "defer");
  assert.equal(riskDisposition("r3", "strict"), "ask");
  assert.equal(riskDisposition("r0", "auto"), "none");
  assert.equal(riskDisposition("r1", "auto"), "none");
});

test("0012 P0: maxGoalRounds 默认 10，可按 campaign 覆盖且边界 fail-closed", () => {
  assert.equal(POLICY_DEFAULTS.maxGoalRounds, 10);
  assert.equal(normalizePolicy().maxGoalRounds, 10);
  assert.equal(normalizePolicy({ maxGoalRounds: 3 }).maxGoalRounds, 3);
  assert.throws(() => normalizePolicy({ maxGoalRounds: 0 }), PolicyError);
  assert.throws(() => normalizePolicy({ maxGoalRounds: 101 }), PolicyError);
  assert.throws(() => normalizePolicy({ maxGoalRounds: 2.5 }), PolicyError);
});

test("权限：三档归一、别名与未知 fail-closed", () => {
  assert.deepEqual([...PERMISSIONS], ["readonly", "workspace", "full"]);
  for (const value of ["readonly", "read-only", "read_only", " READ-ONLY "]) {
    assert.equal(normalizePermission(value), "readonly", value);
  }
  for (const value of ["workspace", "workspace-write", "workspace_write", "write"]) {
    assert.equal(normalizePermission(value), "workspace", value);
  }
  for (const value of ["full", "danger-full-access", "danger_full_access", "all"]) {
    assert.equal(normalizePermission(value), "full", value);
  }
  for (const value of ["root", "", "workspace-write?", "unknown", null, undefined, 1, {}, []]) {
    assert.equal(normalizePermission(value), null, JSON.stringify(value));
  }
});

test("权限默认值：S0/S1 与 readOnly 推断只读，其余写任务推断 workspace，full 永不默认", () => {
  assert.equal(defaultPermission({ stage: "S0", writeMode: "shared" }), "readonly");
  assert.equal(defaultPermission({ stage: "S1", writeMode: "partitioned" }), "readonly");
  assert.equal(defaultPermission({ stage: "S2", writeMode: "readOnly" }), "readonly");
  assert.equal(defaultPermission({ stage: "S2", writeMode: "partitioned" }), "workspace");
  assert.equal(defaultPermission({ stage: "S2", writeMode: "shared" }), "workspace");
  assert.equal(defaultPermission({ stage: "S3", writeMode: "shared" }), "workspace");
  assert.equal(defaultPermission({ stage: "S4" }), "workspace");
  assert.equal(defaultPermission({}), "workspace");
});

test("停批码：BLOCK_CODES 覆盖 A–L 全部出口且 normalizeBlocked 只归一形状", () => {
  for (const code of [
    "preflight_failed", "decompose_failed", "plan_invalid", "runtime_config_invalid",
    "drive_error", "dependency_unsatisfiable", "report_gate", "hard_deadline",
    "envelope_gate", "node_failed", "node_task_error", "canary_rejected", "canary_deferred",
    "cell_rejected", "verification_rejected", "audit_failed", "artifact_changed",
    "lifecycle_blocked", "finalize_blocked",
  ]) {
    assert.equal(BLOCK_CODE_SET.has(code), true, code);
  }
  assert.deepEqual(normalizeBlocked({ code: "node_failed" }), {
    code: "node_failed", reason: null, nodeId: null, evidence: null,
  });
  assert.deepEqual(normalizeBlocked({ code: "" }), { code: null, reason: null, nodeId: null, evidence: null });
  assert.equal(normalizeBlocked("blocked"), null);
  // 未知码不丢弃（面板按原字符串展示，判定侧另有 fail-closed）。
  assert.equal(normalizeBlocked({ code: "future_code", reason: "x" }).code, "future_code");
  assert.equal(Object.isFrozen(BLOCK_CODES), true);
});
