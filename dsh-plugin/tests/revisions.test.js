/**
 * revisions.test.js — 计划/执行 revision 与 grant 覆盖证明纯函数单测。
 *
 * 覆盖：hash 公式与稳定性、字段敏感度、输入校验、grant 覆盖/严格子集/
 * revision 绑定、过期与篡改、失效矩阵。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { canonicalJson, sha256 } from "../lib/ledger.js";
import {
  RevisionError,
  executionRevisionOf,
  grantScopeProof,
  invalidationFor,
  manualSetHash,
  planRevisionOf,
  policyHash,
  workspaceBindingsHash,
} from "../lib/revisions.js";

const NOW = Date.parse("2026-12-14T04:00:00.000Z");
const EXEC = "er_0123456789abcdef";
const CONS = "cr_0123456789abcdef";

const PLAN = {
  units: [
    {
      id: "u1",
      title: "调研",
      prompt: "do A",
      dependsOn: [],
      writeScope: ["src"],
      risk: "r1",
      reversible: true,
      capabilities: ["bash"],
    },
    {
      id: "u2",
      title: "实现",
      prompt: "do B",
      dependsOn: ["u1"],
      writeScope: ["src/lib"],
      risk: "r2",
      reversible: false,
      capabilities: [],
    },
  ],
  integrate: { node: "i1", prompt: "merge" },
  verifyPrompt: "check",
  topology: "serial",
  policyVersion: "2026-12-14",
  manualSetHash: "mh_x",
  workspaceBindingsHash: "wb_x",
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function mutatedPlan(mutate) {
  const plan = clone(PLAN);
  mutate(plan);
  return plan;
}

function makeGrant(overrides = {}) {
  return {
    requestId: "req-1",
    action: "campaign.launch",
    approvedScope: { writeScope: ["src"], tools: ["bash", "git"] },
    risk: "r2",
    policyVersion: "v1",
    expiresAt: "2026-12-14T05:00:00.000Z",
    executionRevision: EXEC,
    constraintRevision: CONS,
    actor: { principalId: "owner", kind: "human", origin: "panel" },
    ...overrides,
  };
}

function makeContext(grant, requestOverrides = {}, currentOverrides = {}) {
  return {
    grant,
    request: {
      action: "campaign.launch",
      scope: { writeScope: ["src/lib"], tools: ["bash"] },
      risk: "r1",
      policyVersion: "v1",
      executionRevision: EXEC,
      constraintRevision: CONS,
      ...requestOverrides,
    },
    current: {
      now: NOW,
      executionRevision: EXEC,
      constraintRevision: CONS,
      ...currentOverrides,
    },
  };
}

test("planRevisionOf：确定性、忽略未知字段、pr_ 前缀", () => {
  const first = planRevisionOf(PLAN);
  assert.match(first, /^pr_[0-9a-f]{16}$/);
  assert.equal(planRevisionOf(clone(PLAN)), first);
  assert.equal(planRevisionOf({ ...clone(PLAN), ignored: { nested: true } }), first);
  assert.notEqual(planRevisionOf(mutatedPlan((plan) => { plan.topology = "parallel"; })), first);
});

test("planRevisionOf：计划内容任一字段变化都会改变 revision", () => {
  const base = planRevisionOf(PLAN);
  const mutations = [
    (plan) => { plan.units[0].title = "改标题"; },
    (plan) => { plan.units[0].prompt = "do A2"; },
    (plan) => { plan.units[1].dependsOn = []; },
    (plan) => { plan.units[1].writeScope = ["src"]; },
    (plan) => { plan.units[1].risk = "r3"; },
    (plan) => { plan.units[0].reversible = false; },
    (plan) => { plan.units[0].capabilities = ["bash", "git"]; },
    (plan) => { plan.integrate.prompt = "merge2"; },
    (plan) => { plan.verifyPrompt = "check2"; },
    (plan) => { plan.policyVersion = "2026-12-15"; },
    (plan) => { plan.manualSetHash = "mh_y"; },
    (plan) => { plan.workspaceBindingsHash = "wb_y"; },
    (plan) => { plan.units.reverse(); },
  ];
  for (const mutate of mutations) {
    assert.notEqual(planRevisionOf(mutatedPlan(mutate)), base, `mutation should change revision: ${mutate}`);
  }
});

test("planRevisionOf：缺省字段归一化后与显式 null/空值等价", () => {
  const minimal = { units: [{ id: "u1" }] };
  const explicit = {
    units: [{
      id: "u1",
      title: "",
      prompt: "",
      dependsOn: [],
      writeScope: [],
      risk: null,
      reversible: null,
      capabilities: [],
    }],
    integrate: null,
    verifyPrompt: "",
    topology: null,
    policyVersion: null,
    manualSetHash: null,
    workspaceBindingsHash: null,
  };
  assert.equal(planRevisionOf(minimal), planRevisionOf(explicit));
});

test("planRevisionOf：非法计划抛 RevisionError", () => {
  const cases = [
    null,
    {},
    { units: "nope" },
    { units: [{ id: "" }] },
    { units: [{ id: "u1" }, { id: "u1" }] },
    { units: [{ id: "u1", dependsOn: "u2" }] },
    { units: [{ id: "u1", title: 1 }] },
    { units: [{ id: "u1", prompt: 1 }] },
    { units: [{ id: "u1", risk: 1 }] },
    { units: [{ id: "u1", reversible: "yes" }] },
    { units: [{ id: "u1", capabilities: [1] }] },
    { units: [], verifyPrompt: 1 },
    { units: [], topology: 1 },
    { units: [], integrate: () => 1 },
  ];
  for (const plan of cases) {
    assert.throws(
      () => planRevisionOf(plan),
      (error) => error instanceof RevisionError && error.status === 422,
    );
  }
});

test("executionRevisionOf：严格五字段公式、er_ 前缀", () => {
  const parts = {
    planRevision: "pr_0000000000000001",
    constraintRevision: "cr_0000000000000001",
    manualSetHash: "mh_x",
    policyHash: "pol_x",
    workspaceBindingsHash: "wb_x",
  };
  const expected = sha256(canonicalJson(parts));
  assert.equal(executionRevisionOf(parts), `er_${expected.slice(0, 16)}`);
  assert.equal(executionRevisionOf({ ...parts, extra: "ignored" }), executionRevisionOf(parts));
  for (const field of Object.keys(parts)) {
    assert.notEqual(
      executionRevisionOf({ ...parts, [field]: "changed" }),
      executionRevisionOf(parts),
      `${field} should affect executionRevision`,
    );
  }
  for (const field of Object.keys(parts)) {
    const missing = { ...parts };
    delete missing[field];
    assert.throws(
      () => executionRevisionOf(missing),
      (error) => error.code === "invalid_execution_parts" && error.details[0].field === field,
    );
  }
  assert.throws(() => executionRevisionOf(null), /必须是对象/);
  assert.throws(() => executionRevisionOf({ ...parts, planRevision: "" }), /planRevision/);
});

test("policyHash：缺省等于空对象、键序无关、pol_ 完整 hash", () => {
  assert.equal(policyHash(), policyHash({}));
  assert.equal(policyHash(null), policyHash({}));
  assert.equal(policyHash({ b: 2, a: 1 }), policyHash({ a: 1, b: 2 }));
  assert.match(policyHash({ a: 1 }), /^pol_[0-9a-f]{64}$/);
  assert.notEqual(policyHash({ a: 1 }), policyHash({ a: 2 }));
  assert.equal(policyHash({ at: new Date(0) }), policyHash({ at: "1970-01-01T00:00:00.000Z" }));
  assert.throws(() => policyHash([]), /必须是普通对象/);
});

test("manualSetHash：集合语义、mh_ 完整 hash", () => {
  const a = { id: "a", version: 1 };
  const b = { id: "b", version: 1 };
  assert.equal(manualSetHash(), manualSetHash([]));
  assert.equal(manualSetHash([a, b]), manualSetHash([b, a]));
  assert.equal(manualSetHash([a, b, a]), manualSetHash([a, b]));
  assert.match(manualSetHash([a]), /^mh_[0-9a-f]{64}$/);
  assert.notEqual(manualSetHash([a]), manualSetHash([b]));
  assert.throws(() => manualSetHash("nope"), /必须是数组/);
});

test("workspaceBindingsHash：对象键序无关、数组集合语义、wb_ 完整 hash", () => {
  assert.equal(workspaceBindingsHash(), workspaceBindingsHash({}));
  assert.equal(
    workspaceBindingsHash({ alpha: { id: 1 }, beta: ["x", "y"] }),
    workspaceBindingsHash({ beta: ["x", "y"], alpha: { id: 1 } }),
  );
  assert.equal(workspaceBindingsHash(["b", "a"]), workspaceBindingsHash(["a", "b"]));
  assert.equal(workspaceBindingsHash(["a", "b", "a"]), workspaceBindingsHash(["a", "b"]));
  assert.match(workspaceBindingsHash({ a: 1 }), /^wb_[0-9a-f]{64}$/);
  assert.notEqual(workspaceBindingsHash({ a: 1 }), workspaceBindingsHash({ a: 2 }));
  assert.notEqual(workspaceBindingsHash({}), workspaceBindingsHash([]));
  assert.throws(() => workspaceBindingsHash(42), /必须是对象或数组/);
});

test("grantScopeProof：revision 一致、scope 真子集 → covered", () => {
  const result = grantScopeProof(makeContext(makeGrant()));
  assert.equal(result.ok, true);
  assert.equal(result.reason, "covered");
  assert.equal(result.proof.subset, true);
  assert.equal(result.proof.equal, false);
  assert.equal(result.proof.revisionsMatch, true);
  assert.equal(result.proof.revision, EXEC);
  assert.equal(result.proof.constraintRevision, CONS);
  assert.match(result.proof.hash, /^[0-9a-f]{64}$/);
  assert.deepEqual(result.proof.scope, { writeScope: ["src/lib"], tools: ["bash"] });
});

test("grantScopeProof：scope 相等 → covered；证明可复算并在 grant 上验签", () => {
  const grant = makeGrant();
  const request = {
    action: "campaign.launch",
    scope: clone(grant.approvedScope),
    risk: "r2",
    policyVersion: "v1",
    executionRevision: EXEC,
    constraintRevision: CONS,
  };
  const first = grantScopeProof(makeContext(grant, request));
  assert.equal(first.ok, true);
  assert.equal(first.reason, "covered");
  assert.equal(first.proof.equal, true);
  assert.equal(grantScopeProof(makeContext(grant, request)).proof.hash, first.proof.hash);

  const signed = { ...grant, proofHash: first.proof.hash };
  assert.equal(grantScopeProof(makeContext(signed, request)).ok, true);

  const tampered = {
    ...signed,
    approvedScope: { writeScope: ["src", "docs"], tools: ["bash", "git"] },
  };
  const tamperResult = grantScopeProof(makeContext(tampered, request));
  assert.equal(tamperResult.ok, false);
  assert.equal(tamperResult.reason, "grant_tampered");
});

test("grantScopeProof：过期、非法过期、缺失过期", () => {
  const expired = grantScopeProof(makeContext(makeGrant({
    expiresAt: "2026-12-14T03:59:59.999Z",
  })));
  assert.equal(expired.reason, "expired");
  assert.equal(expired.proof, null);

  assert.equal(
    grantScopeProof(makeContext(makeGrant({ expiresAt: 0 }))).reason,
    "invalid_expiry",
  );
  const bad = makeGrant();
  delete bad.expiresAt;
  assert.equal(grantScopeProof(makeContext(bad)).reason, "missing_expiry");
  assert.equal(
    grantScopeProof(makeContext(makeGrant({ expiresAt: "not-a-date" }))).reason,
    "invalid_expiry",
  );
  assert.equal(
    grantScopeProof(makeContext(makeGrant({
      expiresAt: String(Date.parse("2026-12-14T05:00:00.000Z")),
    }))).ok,
    true,
  );
});

test("grantScopeProof：scope 扩大、revision 变化、绑定不一致", () => {
  const expanded = grantScopeProof(makeContext(makeGrant(), {
    scope: { writeScope: ["src", "docs"], tools: ["bash"] },
  }));
  assert.equal(expanded.reason, "scope_expanded");

  const equalScope = { writeScope: ["src"], tools: ["bash", "git"] };
  const mismatch = grantScopeProof(makeContext(
    makeGrant({ executionRevision: "er_old", constraintRevision: "cr_old" }),
    { scope: clone(equalScope) },
  ));
  assert.equal(mismatch.reason, "revision_mismatch");

  const subsetOk = grantScopeProof(makeContext(
    makeGrant({ executionRevision: "er_old", constraintRevision: "cr_old" }),
  ));
  assert.equal(subsetOk.ok, true);
  assert.equal(subsetOk.reason, "covered_subset");
  assert.equal(subsetOk.proof.revisionsMatch, false);

  const inconsistent = grantScopeProof(makeContext(
    makeGrant({ constraintRevision: "cr_other" }),
  ));
  assert.equal(inconsistent.reason, "inconsistent_revision_binding");

  const noGrantRevision = makeGrant();
  delete noGrantRevision.executionRevision;
  assert.equal(
    grantScopeProof(makeContext(noGrantRevision)).reason,
    "missing_grant_revision",
  );

  const noCurrentRevision = makeContext(
    makeGrant(),
    { executionRevision: undefined, constraintRevision: undefined },
    { executionRevision: undefined, constraintRevision: undefined },
  );
  assert.equal(
    grantScopeProof(noCurrentRevision).reason,
    "missing_current_revision",
  );
});

test("grantScopeProof：action/risk/policyVersion 门禁", () => {
  assert.equal(
    grantScopeProof(makeContext(makeGrant(), { action: "campaign.stop" })).reason,
    "action_mismatch",
  );
  assert.equal(
    grantScopeProof(makeContext(makeGrant({ action: ["campaign.launch", "campaign.stop"] }))).ok,
    true,
  );
  assert.equal(
    grantScopeProof(makeContext(makeGrant(), { risk: "r3" })).reason,
    "risk_exceeds_grant",
  );
  assert.equal(
    grantScopeProof(makeContext(makeGrant(), { risk: "r9" })).reason,
    "unknown_risk",
  );
  assert.equal(
    grantScopeProof(makeContext(makeGrant(), { policyVersion: "v2" })).reason,
    "policy_version_mismatch",
  );

  const noRisk = makeGrant();
  delete noRisk.risk;
  assert.equal(grantScopeProof(makeContext(noRisk)).reason, "missing_risk");

  const noPolicy = makeGrant();
  delete noPolicy.policyVersion;
  assert.equal(grantScopeProof(makeContext(noPolicy)).reason, "missing_policy_version");
});

test("grantScopeProof：fail-closed 缺失/非法输入", () => {
  assert.equal(grantScopeProof({}).reason, "missing_grant");
  assert.equal(grantScopeProof({ grant: makeGrant() }).reason, "missing_action");
  assert.equal(
    grantScopeProof(makeContext(makeGrant(), { scope: undefined })).reason,
    "missing_scope",
  );
  assert.equal(
    grantScopeProof(makeContext(makeGrant(), { scope: 42 })).reason,
    "invalid_scope",
  );
  assert.equal(
    grantScopeProof(makeContext(
      makeGrant(),
      { executionRevision: undefined, constraintRevision: undefined },
      { executionRevision: undefined, constraintRevision: undefined },
    )).reason,
    "missing_current_revision",
  );
  assert.equal(
    grantScopeProof(makeContext(makeGrant({ approvedScope: 42 }))).reason,
    "invalid_scope",
  );
  assert.equal(
    grantScopeProof(makeContext(makeGrant(), { action: undefined })).reason,
    "missing_action",
  );
});

test("grantScopeProof：inputHash 绑定与字符串/数组 scope", () => {
  const withHash = makeGrant({ inputHash: "hash-abc" });
  assert.equal(
    grantScopeProof(makeContext(withHash)).reason,
    "missing_input_hash",
  );
  assert.equal(
    grantScopeProof(makeContext(withHash, { inputHash: "hash-def" })).reason,
    "input_hash_mismatch",
  );
  assert.equal(
    grantScopeProof(makeContext(withHash, { inputHash: "hash-abc" })).ok,
    true,
  );

  const legacy = makeGrant({ approvedScope: "workspace:alpha" });
  assert.equal(
    grantScopeProof(makeContext(legacy, { scope: "workspace:alpha" })).reason,
    "covered",
  );
  assert.equal(
    grantScopeProof(makeContext(legacy, { scope: "workspace:beta" })).reason,
    "scope_expanded",
  );

  const paths = makeGrant({ approvedScope: ["src"] });
  assert.equal(
    grantScopeProof(makeContext(paths, { scope: ["src/lib"] })).reason,
    "covered",
  );
  assert.equal(
    grantScopeProof(makeContext(paths, { scope: ["src", "docs"] })).reason,
    "scope_expanded",
  );
});

test("invalidationFor：仅 completed 节点按 onChange 失效", () => {
  assert.equal(invalidationFor("reverify", "completed"), "stale");
  assert.equal(invalidationFor("retry", "completed"), "retry");
  assert.equal(invalidationFor("reapprove", "completed"), "reapprove");
  assert.equal(invalidationFor("none", "completed"), "none");
  assert.equal(invalidationFor("unknown", "completed"), "none");
  for (const status of ["running", "failed", "pending", "skipped"]) {
    assert.equal(invalidationFor("reverify", status), "none");
    assert.equal(invalidationFor("retry", status), "none");
    assert.equal(invalidationFor("reapprove", status), "none");
  }
});
