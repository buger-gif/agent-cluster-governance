/**
 * constraints.test.js — 约束生命周期纯函数单测。
 *
 * 覆盖：规范化、scope 五类型、rule 门禁、revision 公式、原子 materialize、
 * supersede/withdraw 链、legacy 迁移、public 投影与错误类型。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  CONSTRAINT_STATUSES,
  ConstraintError,
  ENFORCEMENTS,
  ON_CHANGES,
  SCOPE_TYPES,
  TIMINGS,
  VALIDATIONS,
  activeHash,
  affectedNodeIds,
  constraintRevisionOf,
  legacyConstraintsToOperations,
  materializeConstraints,
  normalizeConstraint,
  normalizeOperation,
  publicConstraint,
  requiredConstraintIds,
  scopeMatches,
} from "../lib/constraints.js";
import { canonicalJson, sha256 } from "../lib/ledger.js";

const NOW = Date.parse("2026-12-14T04:00:00.000Z");
const SOURCE = Object.freeze({ principalId: "owner:local", kind: "human", origin: "panel" });
const ACTOR = Object.freeze({ ...SOURCE, trust: "high" });
const REGISTRY = new Set(["text.length.max", "files.exist"]);

function makeIds(prefix) {
  let index = 0;
  return () => `${prefix}_${(++index).toString(16).padStart(12, "0")}`;
}

function makeConstraint(overrides = {}, options = {}) {
  return normalizeConstraint({
    text: "统一使用 JSON 交付",
    enforcement: ["prompt", "checklist"],
    ...overrides,
  }, {
    now: NOW,
    source: SOURCE,
    registry: REGISTRY,
    idFactory: makeIds("ct"),
    ...options,
  });
}

function makeOperation(overrides = {}, options = {}) {
  return normalizeOperation({
    baseRevision: constraintRevisionOf([]),
    action: "add",
    ...overrides,
  }, {
    now: NOW,
    actor: ACTOR,
    registry: REGISTRY,
    idFactory: makeIds("co"),
    ...options,
  });
}

function opFor(action, baseActive, fields = {}) {
  return normalizeOperation({
    baseRevision: constraintRevisionOf(baseActive),
    action,
    ...fields,
  }, {
    now: NOW,
    actor: ACTOR,
    registry: REGISTRY,
    idFactory: makeIds("co"),
  });
}

function apply(baseActive, operations, options = {}) {
  return materializeConstraints(constraintRevisionOf(baseActive), operations, {
    baseActive,
    now: NOW,
    registry: REGISTRY,
    ...options,
  });
}

test("常量枚举与 task-7 契约一致", () => {
  assert.deepEqual(ENFORCEMENTS, ["prompt", "checklist", "machine", "tool", "approval"]);
  assert.deepEqual(VALIDATIONS, ["machine", "semantic", "human"]);
  assert.deepEqual(SCOPE_TYPES, ["campaign", "node", "role", "phase", "descendants"]);
  assert.deepEqual(TIMINGS, ["nextNode", "nextTurn", "immediate"]);
  assert.deepEqual(ON_CHANGES, ["none", "reverify", "retry", "reapprove"]);
  assert.deepEqual(CONSTRAINT_STATUSES, ["active", "superseded", "withdrawn"]);
});

test("normalizeConstraint 应用全部缺省值并固定字段集", () => {
  const c = makeConstraint({ text: "  统一使用 JSON 交付  " });
  assert.match(c.id, /^ct_[0-9a-f]{12}$/);
  assert.equal(c.text, "统一使用 JSON 交付");
  assert.deepEqual(c.enforcement, ["prompt", "checklist"]);
  assert.equal(c.validation, "semantic");
  assert.equal(c.rule, null);
  assert.equal(c.blocking, true);
  assert.deepEqual(c.scope, { type: "campaign", ids: [] });
  assert.deepEqual(c.timing, { from: "nextNode", onChange: "none" });
  assert.deepEqual(c.source, SOURCE);
  assert.equal(c.status, "active");
  assert.equal(c.supersedes, null);
  assert.equal(c.createdAt, new Date(NOW).toISOString());
  assert.equal(c.note, "");
  assert.deepEqual(Object.keys(c), [
    "id", "key", "text", "enforcement", "validation", "rule", "blocking",
    "scope", "timing", "source", "status", "supersedes", "createdAt", "note",
  ]);
});

test("key 缺省为稳定 slug：ASCII 可读、中文回退 c-<hash12>", () => {
  const a = makeConstraint({ text: "Deliver  Final JSON!" });
  const b = makeConstraint({ text: "Deliver  Final JSON!" });
  assert.equal(a.key, "deliver-final-json");
  assert.equal(b.key, a.key);
  const cjk = makeConstraint({ text: "统一使用 JSON 交付" });
  assert.equal(cjk.key, `c-${sha256("统一使用 JSON 交付").slice(0, 12)}`);
  const explicit = makeConstraint({ text: "任意", key: "delivery.format" });
  assert.equal(explicit.key, "delivery.format");
  assert.throws(() => makeConstraint({ text: "x", key: "-bad key" }), /key/);
});

test("text 非字符串、空串、超过 4000 字符一律 422", () => {
  for (const text of [undefined, null, 42, {}]) {
    assert.throws(
      () => makeConstraint({ text }),
      (error) => error instanceof ConstraintError && error.code === "invalid_text" && error.status === 422,
    );
  }
  assert.throws(() => makeConstraint({ text: "   " }), /不能为空/);
  assert.throws(() => makeConstraint({ text: "x".repeat(4001) }), /4000/);
});

test("enforcement 去重并按固定顺序输出，空/未知枚举拒绝", () => {
  const c = makeConstraint({ enforcement: ["approval", "prompt", "checklist", "prompt"] });
  assert.deepEqual(c.enforcement, ["prompt", "checklist", "approval"]);
  assert.throws(() => makeConstraint({ enforcement: [] }), /不能为空/);
  assert.throws(() => makeConstraint({ enforcement: ["telepathy"] }), /未知 enforcement/);
});

test("machine/tool 必须提供已注册 rule 且 params 为对象", () => {
  assert.throws(() => makeConstraint({ enforcement: ["machine"] }), /必须提供已注册的 rule/);
  assert.throws(
    () => makeConstraint({
      enforcement: ["tool"],
      validation: "machine",
      rule: { name: "nope", params: {} },
    }),
    (error) => error.code === "unknown_rule",
  );
  const c = makeConstraint({
    enforcement: ["machine"],
    validation: "machine",
    rule: { name: "text.length.max", params: { max: 12 } },
  });
  assert.deepEqual(c.rule, { name: "text.length.max", params: { max: 12 } });
  assert.throws(
    () => makeConstraint({
      enforcement: ["machine"],
      validation: "machine",
      rule: { name: "text.length.max", params: [1] },
    }),
    /params 必须是普通对象/,
  );
  assert.throws(
    () => makeConstraint({ validation: "machine" }),
    (error) => error.code === "rule_required",
  );
});

test("semantic 约束携带 rule 被拒绝，未知 validation 被拒绝", () => {
  assert.throws(
    () => makeConstraint({ validation: "semantic", rule: { name: "text.length.max", params: {} } }),
    (error) => error.code === "semantic_rule_forbidden",
  );
  assert.throws(() => makeConstraint({ validation: "vibes" }), /未知 validation/);
});

test("scope 五类型：campaign/node/role/phase/descendants 与非法组合", () => {
  assert.deepEqual(makeConstraint({ scope: "campaign" }).scope, { type: "campaign", ids: [] });
  assert.deepEqual(makeConstraint({ scope: { type: "node", ids: ["u1", "u1", "u2"] } }).scope, {
    type: "node",
    ids: ["u1", "u2"],
  });
  assert.deepEqual(makeConstraint({ scope: { type: "role", ids: ["executor", "auditor"] } }).scope, {
    type: "role",
    ids: ["executor", "auditor"],
  });
  assert.deepEqual(makeConstraint({ scope: { type: "phase", ids: ["plan", "execute", "verify"] } }).scope, {
    type: "phase",
    ids: ["plan", "execute", "verify"],
  });
  assert.deepEqual(makeConstraint({ scope: { type: "descendants", ids: ["u1"] } }).scope, {
    type: "descendants",
    ids: ["u1"],
  });
  assert.throws(() => makeConstraint({ scope: { type: "campaign", ids: ["u1"] } }), /不允许 ids/);
  assert.throws(() => makeConstraint({ scope: { type: "node", ids: [] } }), /不能为空/);
  assert.throws(() => makeConstraint({ scope: { type: "phase", ids: ["deploy"] } }), /未知 phase/);
  assert.throws(() => makeConstraint({ scope: { type: "role", ids: ["wizard"] } }), /未知 role/);
  assert.throws(() => makeConstraint({ scope: { type: "galaxy", ids: ["x"] } }), /未知 scope 类型/);
});

test("timing 缺省值与非法枚举", () => {
  assert.deepEqual(makeConstraint({ timing: "immediate" }).timing, {
    from: "immediate",
    onChange: "none",
  });
  assert.deepEqual(makeConstraint({ timing: { from: "nextTurn", onChange: "reverify" } }).timing, {
    from: "nextTurn",
    onChange: "reverify",
  });
  assert.throws(() => makeConstraint({ timing: "later" }), /未知 timing.from/);
  assert.throws(() => makeConstraint({ timing: { from: "nextNode", onChange: "panic" } }), /onChange/);
});

test("新建 status 只允许 active；blocking/note 类型校验", () => {
  assert.throws(
    () => makeConstraint({ status: "superseded" }),
    (error) => error.code === "invalid_status",
  );
  assert.throws(() => makeConstraint({ blocking: "yes" }), /blocking 必须是布尔值/);
  assert.throws(() => makeConstraint({ note: 42 }), /note 必须是字符串/);
  assert.throws(() => makeConstraint({ note: "x".repeat(2001) }), /超过 2000/);
  assert.equal(makeConstraint({ blocking: false, note: "  仅记录  " }).note, "仅记录");
});

test("source 必须由宿主注入；body 自证来源被忽略", () => {
  assert.throws(
    () => normalizeConstraint({ text: "x", enforcement: ["prompt"], source: SOURCE }, { now: NOW }),
    (error) => error.code === "missing_source",
  );
  const bodyClaim = { principalId: "attacker", kind: "human", origin: "http-body" };
  const c = normalizeConstraint(
    { text: "x", enforcement: ["prompt"], source: bodyClaim },
    { now: NOW, source: SOURCE },
  );
  assert.deepEqual(c.source, SOURCE);
  assert.throws(
    () => normalizeConstraint(
      { text: "x", enforcement: ["prompt"] },
      { now: NOW, source: { ...SOURCE, kind: "root" } },
    ),
    /source.kind/,
  );
});

test("normalizeOperation add：固定形状、actor 带 trust、constraint 来源不可自证", () => {
  const op = makeOperation({
    constraint: {
      text: "输出 JSON",
      enforcement: ["prompt"],
      source: { principalId: "body", kind: "human", origin: "body" },
    },
    expectedActiveHash: sha256("expected"),
  });
  assert.match(op.operationId, /^co_[0-9a-f]{12}$/);
  assert.equal(op.action, "add");
  assert.equal(op.targetId, null);
  assert.equal(op.baseRevision, constraintRevisionOf([]));
  assert.deepEqual(op.actor, ACTOR);
  assert.equal(op.expectedActiveHash, sha256("expected"));
  assert.deepEqual(op.constraint.source, SOURCE);
  assert.equal(op.constraint.source.trust, undefined);
  assert.match(op.constraint.id, /^ct_[0-9a-f]{12}$/);
});

test("operation 语义：add/supersede/withdraw 的 target 与 constraint 互斥", () => {
  const base = [makeConstraint({ id: "ct_000000000001", text: "Alpha" })];
  const target = base[0].id;

  assert.throws(
    () => makeOperation({ constraint: { text: "x", enforcement: ["prompt"], supersedes: target } }),
    (error) => error.code === "add_must_not_supersede",
  );
  assert.throws(
    () => makeOperation({
      action: "supersede",
      constraint: { text: "Alpha v2", key: "alpha", enforcement: ["prompt"] },
    }),
    (error) => error.code === "missing_target",
  );
  const supersede = opFor("supersede", base, {
    targetId: target,
    constraint: { text: "Alpha v2", key: "alpha", enforcement: ["prompt"] },
  });
  assert.equal(supersede.targetId, target);
  assert.equal(supersede.constraint.supersedes, target);
  assert.equal(supersede.constraint.status, "active");

  assert.throws(
    () => makeOperation({
      action: "withdraw",
      targetId: target,
      constraint: { text: "x", enforcement: ["prompt"] },
    }),
    (error) => error.code === "invalid_constraint",
  );
  assert.throws(() => makeOperation({ action: "delete" }), /未知 operation.action/);
  assert.throws(
    () => normalizeOperation({ baseRevision: constraintRevisionOf([]), action: "add", constraint: { text: "x" } }, { now: NOW }),
    (error) => error.code === "missing_actor",
  );
  assert.throws(
    () => makeOperation({ baseRevision: "cr_nope" }),
    (error) => error.code === "invalid_base_revision",
  );
});

test("activeHash 严格按公式、与顺序相关；revision 取前 16 位", () => {
  const a = makeConstraint({ id: "ct_000000000001", text: "Alpha" });
  const b = makeConstraint({ id: "ct_000000000002", text: "Beta" });
  const active = [a, b];
  const expected = sha256(canonicalJson({
    schemaVersion: 1,
    constraints: active.map(publicConstraint),
  }));
  assert.equal(activeHash(active), expected);
  assert.equal(constraintRevisionOf(active), `cr_${expected.slice(0, 16)}`);
  assert.notEqual(activeHash([b, a]), activeHash([a, b]));
  assert.match(constraintRevisionOf([]), /^cr_[0-9a-f]{16}$/);
});

test("materialize 按操作顺序 add，返回 active/byKey/applied 与一致 revision", () => {
  const a = makeConstraint({ id: "ct_000000000001", text: "Alpha" });
  const b = makeConstraint({ id: "ct_000000000002", text: "Beta" });
  const ops = [
    makeOperation({ constraint: a }),
    makeOperation({ constraint: b }),
  ];
  const result = apply([], ops);
  assert.equal(result.ok, true);
  assert.deepEqual(result.active.map((item) => item.key), ["alpha", "beta"]);
  assert.deepEqual(result.active[0], a);
  assert.equal(result.byKey.alpha.id, a.id);
  assert.deepEqual(result.applied.map((item) => item.action), ["add", "add"]);
  assert.deepEqual(result.applied.map((item) => item.targetId), [null, null]);
  assert.equal(result.hash, activeHash(result.active));
  assert.equal(result.constraintRevision, constraintRevisionOf(result.active));
});

test("add 同 key 未先 supersede → 409，baseActive 不被污染", () => {
  const a = makeConstraint({ id: "ct_000000000001", text: "Alpha" });
  const duplicate = makeConstraint({ id: "ct_000000000002", text: "Alpha" });
  const base = [a];
  const before = structuredClone(base);
  assert.throws(
    () => apply(base, [opFor("add", base, { constraint: duplicate })]),
    (error) => error instanceof ConstraintError
      && error.status === 409
      && error.code === "key_conflict"
      && error.details[0].key === "alpha",
  );
  assert.deepEqual(base, before);
});

test("expectedActiveHash 在 options 与 operation 两层都校验", () => {
  const a = makeConstraint({ id: "ct_000000000001", text: "Alpha" });
  const op = makeOperation({ constraint: a });
  assert.throws(
    () => apply([], [op], { expectedActiveHash: sha256("wrong") }),
    (error) => error.status === 409 && error.code === "stale_revision",
  );
  const wrongOp = makeOperation({
    constraint: a,
    expectedActiveHash: sha256("wrong"),
  });
  assert.throws(
    () => apply([], [wrongOp]),
    (error) => error.status === 409 && error.code === "stale_revision",
  );
  const ok = apply([], [makeOperation({ constraint: a, expectedActiveHash: activeHash([]) })]);
  assert.equal(ok.active.length, 1);
});

test("operation.baseRevision 与批次 baseRevision 不一致 → 409，且不改 baseActive", () => {
  const a = makeConstraint({ id: "ct_000000000001", text: "Alpha" });
  const b = makeConstraint({ id: "ct_000000000002", text: "Beta" });
  const base = [a];
  const before = structuredClone(base);
  const stale = normalizeOperation({
    baseRevision: constraintRevisionOf([]),
    action: "add",
    constraint: b,
  }, {
    now: NOW,
    actor: ACTOR,
    registry: REGISTRY,
    idFactory: makeIds("co"),
  });
  assert.throws(
    () => apply(base, [stale]),
    (error) => error instanceof ConstraintError
      && error.status === 409
      && error.code === "base_revision_mismatch",
  );
  assert.deepEqual(base, before);
});

test("supersede 链：同 key 原位替换、旧目标退出 active", () => {
  const v1 = makeConstraint({ id: "ct_000000000001", text: "Alpha", key: "alpha" });
  const base = [v1];
  const v2 = makeConstraint({
    id: "ct_000000000002",
    text: "Alpha v2",
    key: "alpha",
  });
  const first = apply(base, [opFor("supersede", base, { targetId: v1.id, constraint: v2 })]);
  assert.deepEqual(first.active.map((item) => item.id), [v2.id]);
  assert.equal(first.active[0].supersedes, v1.id);
  assert.equal(first.applied[0].action, "supersede");
  assert.equal(first.applied[0].targetId, v1.id);

  const v3 = makeConstraint({ id: "ct_000000000003", text: "Alpha v3", key: "alpha" });
  const second = apply(first.active, [
    opFor("supersede", first.active, { targetId: v2.id, constraint: v3 }),
  ]);
  assert.deepEqual(second.active.map((item) => item.id), [v3.id]);
  assert.equal(second.active[0].supersedes, v2.id);
});

test("supersede key 不一致 / target 不 active / withdraw 不存在均 409", () => {
  const a = makeConstraint({ id: "ct_000000000001", text: "Alpha" });
  const base = [a];
  const wrongKey = makeConstraint({ id: "ct_000000000002", text: "Beta" });
  assert.throws(
    () => apply(base, [opFor("supersede", base, { targetId: a.id, constraint: wrongKey })]),
    (error) => error.status === 409 && error.code === "key_mismatch",
  );
  const missingTarget = makeConstraint({ id: "ct_000000000003", text: "Gamma" });
  assert.throws(
    () => apply(base, [opFor("withdraw", base, { targetId: "ct_00000000ffff" })]),
    (error) => error.status === 409 && error.code === "target_not_active",
  );
  assert.throws(
    () => apply([], [opFor("withdraw", [], { targetId: missingTarget.id })]),
    (error) => error.code === "target_not_active",
  );
});

test("withdraw 后同 key 可重新 add", () => {
  const a = makeConstraint({ id: "ct_000000000001", text: "Alpha" });
  const base = [a];
  const withdrawn = apply(base, [opFor("withdraw", base, { targetId: a.id })]);
  assert.deepEqual(withdrawn.active, []);
  const again = makeConstraint({ id: "ct_000000000002", text: "Alpha" });
  const reAdded = apply(withdrawn.active, [
    opFor("add", withdrawn.active, { constraint: again }),
  ]);
  assert.deepEqual(reAdded.active.map((item) => item.id), [again.id]);
});

test("materialize 原子性：后续操作失败不返回部分状态、不修改 baseActive", () => {
  const a = makeConstraint({ id: "ct_000000000001", text: "Alpha" });
  const b = makeConstraint({ id: "ct_000000000002", text: "Beta" });
  const base = [a];
  const before = structuredClone(base);
  const ops = [
    opFor("add", base, { constraint: b }),
    opFor("withdraw", base, { targetId: "ct_00000000ffff" }),
  ];
  assert.throws(() => apply(base, ops), (error) => error.code === "target_not_active");
  assert.deepEqual(base, before);
  assert.equal(constraintRevisionOf(base), constraintRevisionOf([a]));
});

test("scopeMatches：五类型、role 回退 kind、descendants 传递闭包", () => {
  const node = { id: "u2", kind: "executor", phase: "execute", dependsOn: ["u1"] };
  assert.equal(scopeMatches({ type: "campaign", ids: [] }, node), true);
  assert.equal(scopeMatches({ type: "node", ids: ["u2"] }, node), true);
  assert.equal(scopeMatches({ type: "node", ids: ["u1"] }, node), false);
  assert.equal(scopeMatches({ type: "role", ids: ["executor"] }, node), true);
  assert.equal(scopeMatches({ type: "role", ids: ["verifier"] }, node), false);
  assert.equal(scopeMatches({ type: "phase", ids: ["execute"] }, node), true);
  assert.equal(scopeMatches({ type: "phase", ids: ["verify"] }, node), false);
  assert.equal(scopeMatches({ type: "descendants", ids: ["u2"] }, node), true);
  assert.equal(scopeMatches({ type: "descendants", ids: ["u1"] }, node), true);
  assert.equal(scopeMatches({ type: "descendants", ids: ["root"] }, node, {
    parents: { u1: ["root"], root: [] },
  }), true);
  assert.equal(scopeMatches({ type: "descendants", ids: ["other"] }, node), false);
  assert.equal(scopeMatches({ type: "node", ids: ["u2"] }, { id: "u2", role: "auditor" }), true);
});

test("requiredConstraintIds 过滤 scope 并按 key 排序（blocking 由调用方过滤）", () => {
  const node = { id: "u1", kind: "executor" };
  const campaign = makeConstraint({
    id: "ct_000000000001",
    key: "z-campaign",
    text: "全局",
  });
  const targeted = makeConstraint({
    id: "ct_000000000002",
    key: "a-node",
    text: "节点",
    scope: { type: "node", ids: ["u1"] },
    blocking: false,
  });
  const other = makeConstraint({
    id: "ct_000000000003",
    key: "m-other",
    text: "其它",
    scope: { type: "node", ids: ["u2"] },
  });
  const superseded = { ...targeted, id: "ct_000000000004", status: "superseded" };
  assert.deepEqual(
    requiredConstraintIds([campaign, other, targeted, superseded], node),
    [targeted.id, campaign.id],
  );
  assert.deepEqual(requiredConstraintIds([], node), []);
});

test("affectedNodeIds：仅 completed 且按 onChange 触发", () => {
  const nodes = [
    { id: "root", status: "completed" },
    { id: "mid", dependsOn: ["root"], status: "completed" },
    { id: "leaf", dependsOn: ["mid"], status: "completed" },
    { id: "sibling", dependsOn: [], status: "completed" },
    { id: "running", dependsOn: ["root"], status: "running" },
  ];
  const all = [makeConstraint({ id: "ct_000000000001", text: "全局" })];
  assert.deepEqual(affectedNodeIds(all, { onChange: "none" }, nodes), []);
  assert.deepEqual(affectedNodeIds(all, { onChange: "unknown" }, nodes), []);
  assert.deepEqual(affectedNodeIds(all, { onChange: "reverify" }, nodes), [
    "leaf", "mid", "root", "sibling",
  ]);
  const leaf = [makeConstraint({
    id: "ct_000000000002",
    text: "叶子",
    scope: { type: "node", ids: ["leaf"] },
  })];
  assert.deepEqual(affectedNodeIds(leaf, { onChange: "retry" }, nodes), ["leaf"]);
  const descendants = [makeConstraint({
    id: "ct_000000000003",
    text: "root 下游",
    scope: { type: "descendants", ids: ["root"] },
  })];
  assert.deepEqual(affectedNodeIds(descendants, { onChange: "reapprove" }, nodes), [
    "leaf", "mid", "root",
  ]);
});

test("legacyConstraintsToOperations：映射、去重、空串跳过、来源降级", () => {
  const factory = makeIds("co");
  const ops = legacyConstraintsToOperations(
    ["  Use JSON  ", "use   json", "", { text: "Second" }, "SECOND"],
    { now: NOW, source: "human", idFactory: factory },
  );
  assert.equal(ops.length, 2);
  for (const op of ops) {
    assert.equal(op.action, "add");
    assert.equal(op.baseRevision, constraintRevisionOf([]));
    assert.equal(op.actor.kind, "integration");
    assert.equal(op.actor.principalId, "legacy:human");
    assert.equal(op.actor.origin, "legacy");
    assert.deepEqual(op.constraint.enforcement, ["prompt", "checklist"]);
    assert.equal(op.constraint.validation, "semantic");
    assert.deepEqual(op.constraint.scope, { type: "campaign", ids: [] });
    assert.deepEqual(op.constraint.timing, { from: "nextNode", onChange: "none" });
    assert.equal(op.constraint.blocking, true);
  }
  assert.equal(ops[0].constraint.text, "Use JSON");
  assert.equal(ops[1].constraint.text, "Second");
  const result = apply([], ops);
  assert.deepEqual(result.active.map((item) => item.text), ["Use JSON", "Second"]);
});

test("publicConstraint 只保留契约字段、深拷贝并剔除 source.trust", () => {
  const normalized = makeConstraint({
    text: "Use JSON",
    note: "  note  ",
    rule: { name: "text.length.max", params: { max: 8 } },
    validation: "human",
    enforcement: ["prompt", "approval"],
  });
  const projected = publicConstraint({
    ...normalized,
    extra: "drop",
    source: { ...normalized.source, trust: "high" },
    scope: { ...normalized.scope, ids: [] },
  });
  assert.equal(projected.extra, undefined);
  assert.equal(Object.keys(projected).length, 14);
  assert.deepEqual(projected.source, SOURCE);
  assert.deepEqual(projected.enforcement, ["prompt", "approval"]);
  assert.equal(projected.note, "note");
  assert.deepEqual(projected.rule, { name: "text.length.max", params: { max: 8 } });
  projected.rule.params.max = 99;
  assert.equal(normalized.rule.params.max, 8);
});

test("ConstraintError 携带稳定 code/status/details", () => {
  try {
    makeConstraint({ text: "x", enforcement: ["unknown"] });
    assert.fail("应当抛错");
  } catch (error) {
    assert.equal(error instanceof ConstraintError, true);
    assert.equal(error.name, "ConstraintError");
    assert.equal(error.code, "invalid_enforcement");
    assert.equal(error.status, 422);
    assert.equal(Array.isArray(error.details), true);
    assert.equal(error.details[0].value, "unknown");
  }
});
