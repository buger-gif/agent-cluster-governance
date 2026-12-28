import assert from "node:assert/strict";
import test from "node:test";
import {
  APPROVAL_REPLY_PATTERN,
  CHANGE_ORDER_STATES,
  CHALLENGE_TTL_MS,
  CHARTER_ENTRY_KINDS,
  CHARTER_GENERATOR,
  CHARTER_VERSION,
  ChangeOrderBook,
  CharterError,
  buildCharter,
  buildCharterFromWorkspace,
  changeOrderDuty,
  charterHashOf,
  detectDeviation,
  diffCharters,
  generateChangeOrder,
  inferEntryKind,
  parseApprovalReply,
  parseCharterFile,
  readCharterSources,
  verifyCharter,
} from "../lib/charter.js";
import { sha256 } from "../lib/ledger.js";

const BASE = Date.parse("2026-01-01T00:00:00.000Z");
const MINUTE = 60_000;

const AGENTS_MD = [
  "# AGENTS.md",
  "",
  "## 仓库红线",
  "",
  "- 不提交任何真实凭据",
  "- 运行期状态只写 ~/.dsh/storages/",
  "",
  "## 开发流程",
  "",
  "- 行为变更先改 spec",
  "  - 嵌套项不算独立条目",
  "",
  "```bash",
  "- 代码块里的列表不是宪章条目",
  "```",
  "",
].join("\n");

const DECISION_MD = [
  "# 0001 治理模型",
  "",
  "## 决策",
  "",
  "- 采用用户—项目负责人治理模型",
  "- 不可逆动作必须人类签字",
  "",
].join("\n");

let nonceSeq = 0;
function nonceFactory() {
  nonceSeq += 1;
  return nonceSeq.toString(16).padStart(16, "0");
}

function baseCharter() {
  return buildCharter({
    workspaceId: "ws-1",
    files: [
      { path: "AGENTS.md", content: AGENTS_MD },
      { path: "docs/decisions/0001-projectOwner.md", content: DECISION_MD },
    ],
    decisions: [{
      id: "de_aaaaaaaaaaaa",
      title: "P0 切片验收通过",
      summary: "1198 测试全绿",
      campaignId: "c-1",
      acceptedAt: "2026-01-02T00:00:00.000Z",
      evidenceHash: sha256("evidence"),
    }],
    now: BASE,
  });
}

test("inferEntryKind: 决策文件/红线/验收/约定按确定性规则归类", () => {
  assert.equal(inferEntryKind({ path: "docs/decisions/0001-x.md", heading: "决策", text: "采用 A" }), "decision");
  assert.equal(inferEntryKind({ path: "AGENTS.md", heading: "仓库红线", text: "不提交凭据" }), "redline");
  assert.equal(inferEntryKind({ path: "AGENTS.md", heading: "验收", text: "跑门禁" }), "acceptance");
  assert.equal(inferEntryKind({ path: "AGENTS.md", heading: "开发流程", text: "先写 spec" }), "convention");
  assert.equal(inferEntryKind({ path: "AGENTS.md", heading: "其他", text: "禁止跳过门禁" }), "redline");
  assert.equal(inferEntryKind(), "convention");
});

test("parseCharterFile: 标题栈、行号、代码块忽略、重复文本得到不同 id", () => {
  const entries = parseCharterFile({ path: "AGENTS.md", content: AGENTS_MD });
  assert.equal(entries.length, 4);
  const first = entries[0];
  assert.equal(first.kind, "redline");
  assert.equal(first.heading, "AGENTS.md / 仓库红线");
  assert.equal(first.line, 5);
  assert.equal(first.text, "不提交任何真实凭据");
  assert.match(first.id, /^ce_[0-9a-f]{12}$/);
  assert.equal(first.hash, sha256("不提交任何真实凭据"));
  assert.deepEqual(first.tags, ["immutable"]);
  assert.deepEqual(entries[1].tags, ["immutable"]);
  assert.equal(entries[2].heading, "AGENTS.md / 开发流程");
  const hard = parseCharterFile({ path: "AGENTS.md", content: "## 约束\n- 禁止跳过门禁\n" });
  assert.deepEqual(hard[0].tags, ["immutable", "hard"]);
  assert.ok(entries.every((entry) => entry.text !== "代码块里的列表不是宪章条目"));
  const ids = new Set(entries.map((entry) => entry.id));
  assert.equal(ids.size, entries.length);

  // 同一文本出现在不同标题下 → 不同条目；完全相同则 ordinal 区分
  const dup = parseCharterFile({ path: "GOVERNANCE.md", content: "## A\n- 同一条\n## B\n- 同一条\n" });
  assert.equal(dup.length, 2);
  assert.notEqual(dup[0].id, dup[1].id);

  const hinted = parseCharterFile({ path: "GOVERNANCE.md", content: "- x\n", kindHint: "decision" });
  assert.equal(hinted[0].kind, "decision");

  assert.throws(() => parseCharterFile({ path: "/abs/path.md", content: "" }), CharterError);
  assert.throws(() => parseCharterFile({ path: "../escape.md", content: "" }), CharterError);
  assert.throws(() => parseCharterFile({ path: "AGENTS.md", content: 42 }), CharterError);
  assert.throws(() => parseCharterFile({ path: "AGENTS.md", content: "", kindHint: "bogus" }), CharterError);
});

test("buildCharter: 条目/来源/hash/charterId，文件顺序无关", () => {
  const charter = baseCharter();
  assert.equal(charter.version, CHARTER_VERSION);
  assert.equal(charter.generator, CHARTER_GENERATOR);
  assert.equal(charter.workspaceId, "ws-1");
  assert.equal(charter.generatedAt, new Date(BASE).toISOString());
  assert.match(charter.hash, /^[0-9a-f]{64}$/);
  assert.equal(charter.charterId, `charter_${charter.hash.slice(0, 12)}`);
  assert.equal(charter.entries.length, 6);
  assert.deepEqual(charter.sources.map((source) => source.path), ["AGENTS.md", "docs/decisions/0001-projectOwner.md"]);
  const agents = charter.sources[0];
  assert.equal(agents.hash, sha256(AGENTS_MD));
  assert.equal(agents.bytes, Buffer.byteLength(AGENTS_MD, "utf8"));
  assert.equal(charter.decisions.length, 1);
  assert.equal(charter.decisions[0].id, "de_aaaaaaaaaaaa");

  const reversed = buildCharter({
    workspaceId: "ws-1",
    files: [
      { path: "docs/decisions/0001-projectOwner.md", content: DECISION_MD },
      { path: "AGENTS.md", content: AGENTS_MD },
    ],
    decisions: charter.decisions,
    now: BASE + 5 * MINUTE,
  });
  assert.equal(reversed.hash, charter.hash);
  assert.equal(reversed.charterId, charter.charterId);
  // generatedAt 不参与 hash
  assert.notEqual(reversed.generatedAt, charter.generatedAt);
  assert.equal(charterHashOf(reversed), charter.hash);

  const empty = buildCharter({ workspaceId: "ws-empty", files: [], now: BASE });
  assert.deepEqual(empty.entries, []);
  assert.equal(empty.sources.length, 0);
  assert.equal(empty.decisions.length, 0);
  assert.match(empty.hash, /^[0-9a-f]{64}$/);
});

test("buildCharter: 决策自动生成 id，输入错误 fail-closed", () => {
  const charter = buildCharter({
    workspaceId: "ws-1",
    files: [],
    decisions: [
      { title: "B", campaignId: "c-2", acceptedAt: "2026-01-03T00:00:00.000Z" },
      { id: "de_zzzzzzzzzzzz", title: "A", summary: "" },
    ],
    now: BASE,
  });
  assert.equal(charter.decisions.length, 2);
  const derived = charter.decisions.find((decision) => decision.id.startsWith("de_") && decision.title === "B");
  assert.match(derived.id, /^de_[0-9a-f]{12}$/);
  assert.deepEqual(
    charter.decisions.map((decision) => decision.id),
    [...charter.decisions.map((decision) => decision.id)].sort(),
  );

  assert.throws(() => buildCharter({ workspaceId: "", files: [] }), CharterError);
  assert.throws(() => buildCharter({ workspaceId: "ws-1", files: [{ path: "AGENTS.md" }] }), CharterError);
  assert.throws(
    () => buildCharter({
      workspaceId: "ws-1",
      files: [{ path: "AGENTS.md", content: "" }, { path: "AGENTS.md", content: "" }],
    }),
    CharterError,
  );
  assert.throws(() => buildCharter({ workspaceId: "ws-1", files: [], decisions: [{ title: "" }] }), CharterError);
  assert.throws(() => buildCharter({ workspaceId: "ws-1", files: [], decisions: "nope" }), CharterError);
  assert.throws(
    () => buildCharter({ workspaceId: "ws-1", files: [], decisions: [{ title: "x", evidenceHash: "bad" }] }),
    CharterError,
  );
});

test("verifyCharter/charterHashOf: 篡改条目即失效，时间字段不影响", () => {
  const charter = baseCharter();
  assert.deepEqual(verifyCharter(charter), { ok: true, expected: charter.hash, actual: charter.hash, reason: null });

  const tampered = JSON.parse(JSON.stringify(charter));
  tampered.entries[0].text = "被改过的红线";
  const result = verifyCharter(tampered);
  assert.equal(result.ok, false);
  assert.notEqual(result.expected, result.actual);
  assert.equal(result.reason, "hash mismatch");

  const tamperedKind = JSON.parse(JSON.stringify(charter));
  tamperedKind.entries[0].kind = "convention";
  assert.equal(verifyCharter(tamperedKind).ok, false);

  const tamperedDecision = JSON.parse(JSON.stringify(charter));
  tamperedDecision.decisions[0].summary = "换说法";
  assert.equal(verifyCharter(tamperedDecision).ok, false);

  assert.equal(verifyCharter("nope").ok, false);
  assert.throws(() => charterHashOf(null), CharterError);
});

test("diffCharters: 新增/删除/修改条目与来源", () => {
  const before = baseCharter();
  const changedFile = AGENTS_MD.replace("不提交任何真实凭据", "不提交凭据");
  const after = buildCharter({
    workspaceId: "ws-1",
    files: [
      { path: "AGENTS.md", content: changedFile },
      { path: "docs/decisions/0001-projectOwner.md", content: DECISION_MD },
      { path: "docs/decisions/0002-new.md", content: "# 0002\n- 新决策\n" },
    ],
    decisions: before.decisions,
    now: BASE,
  });
  const diff = diffCharters(before, after);
  // 条目 id 含 text hash：改文案 = 删除旧 id + 新增新 id，changed 只对同一 id 的 kind/heading 变化生效
  assert.equal(diff.added.length, 2);
  assert.equal(diff.removed.length, 1);
  assert.equal(diff.changed.length, 0);
  assert.equal(diff.removed[0].text, "不提交任何真实凭据");
  assert.deepEqual(
    diff.added.map((entry) => entry.text).sort(),
    ["不提交凭据", "新决策"],
  );
  assert.deepEqual(
    diff.sourceChanges.map((change) => change.path).sort(),
    ["AGENTS.md", "docs/decisions/0002-new.md"],
  );
  const none = diffCharters(before, baseCharter());
  assert.deepEqual(none, { added: [], removed: [], changed: [], sourceChanges: [] });
});

test("detectDeviation: 计划必须引用当前宪章 hash 与条目", () => {
  const charter = baseCharter();
  const entry = charter.entries[0];

  const ok = detectDeviation({
    charter,
    plan: { charterHash: charter.hash, charterRefs: [entry.id], changes: [] },
  });
  assert.deepEqual(ok, { ok: true, dutyKind: "charter.deviation", deviations: [] });

  const missing = detectDeviation({ charter, plan: {} });
  assert.equal(missing.ok, false);
  assert.equal(missing.dutyKind, "charter.deviation");
  assert.deepEqual(missing.deviations.map((deviation) => deviation.code).sort(), [
    "charter.unreferenced",
    "charter.unreferenced",
  ]);

  const stale = detectDeviation({ charter, plan: { charterHash: sha256("old"), charterRefs: [entry.id] } });
  assert.equal(stale.ok, false);
  assert.equal(stale.deviations[0].code, "charter.stale");
  assert.equal(stale.deviations[0].expected, charter.hash);

  const unknown = detectDeviation({
    charter,
    plan: { charterHash: charter.hash, charterRefs: ["ce_ffffffffffff"] },
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.deviations[0].code, "charter.unknown_reference");
  assert.equal(unknown.deviations[0].entryId, "ce_ffffffffffff");

  assert.throws(() => detectDeviation({ charter: null, plan: {} }), CharterError);
  assert.throws(() => detectDeviation({ charter, plan: null }), CharterError);
});

test("detectDeviation: 改宪章条目必须绑定 approved 变更单且 scope 一致", () => {
  const charter = baseCharter();
  const entry = charter.entries[0];
  const basePlan = {
    charterHash: charter.hash,
    charterRefs: [entry.id],
    changes: [{ entryId: entry.id, before: entry.text, after: "改法" }],
  };

  const blocked = detectDeviation({ charter, plan: basePlan });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.deviations[0].code, "charter.change_order_required");

  const approved = detectDeviation({
    charter,
    plan: {
      ...basePlan,
      changeOrders: [{ state: "approved", decisionRef: entry.id, scopeHash: charter.hash }],
    },
  });
  assert.equal(approved.ok, true);

  const wrongScope = detectDeviation({
    charter,
    plan: {
      ...basePlan,
      changeOrders: [{ state: "approved", decisionRef: entry.id, scopeHash: sha256("old-charter") }],
    },
  });
  assert.equal(wrongScope.ok, false);
  assert.equal(wrongScope.deviations[0].code, "charter.change_order_required");

  const unapproved = detectDeviation({
    charter,
    plan: { ...basePlan, changeOrders: [{ state: "proposed", decisionRef: entry.id }] },
  });
  assert.equal(unapproved.ok, false);

  const unknownEntry = detectDeviation({
    charter,
    plan: { charterHash: charter.hash, charterRefs: [], changes: [{ entryId: "ce_ffffffffffff" }] },
  });
  assert.equal(unknownEntry.ok, false);
  assert.equal(unknownEntry.deviations[0].code, "charter.change_unknown_ref");
});

test("generateChangeOrder: 字段齐全、id 内容确定、dueAt 必须未来", () => {
  const charter = baseCharter();
  const entry = charter.entries.find((candidate) => candidate.kind === "redline");
  const order = generateChangeOrder({
    charter,
    entryId: entry.id,
    current: entry.text,
    proposed: "放宽红线",
    impact: "允许更多写入",
    rollback: "还原条目",
    costOfNoAction: "无法推进",
    dueAt: new Date(BASE + 60 * MINUTE).toISOString(),
    now: BASE,
    nonceFactory,
    policyVersion: "gov-v1",
    requestedBy: "projectOwner_aaaaaaaaaaaa",
    seq: 3,
  });
  assert.equal(order.state, "proposed");
  assert.equal(order.decisionRef, entry.id);
  assert.equal(order.entryKind, "redline");
  assert.equal(order.workspaceId, "ws-1");
  assert.equal(order.scopeHash, charter.hash);
  assert.equal(order.issuedSeq, 3);
  assert.equal(order.policyVersion, "gov-v1");
  assert.equal(order.challenge.state, "pending");
  assert.equal(order.challenge.scopeHash, charter.hash);
  assert.equal(order.challenge.policyVersion, "gov-v1");
  assert.match(order.challenge.id, /^ch_[0-9a-f]{16}$/);
  assert.equal(order.challenge.expiresAt, new Date(BASE + CHALLENGE_TTL_MS).toISOString());
  assert.match(order.id, /^co_[0-9a-f]{12}$/);
  assert.match(order.hash, /^[0-9a-f]{64}$/);

  const again = generateChangeOrder({
    charter,
    entryId: entry.id,
    current: entry.text,
    proposed: "放宽红线",
    impact: "换了说明",
    rollback: "x",
    costOfNoAction: "y",
    dueAt: new Date(BASE + 120 * MINUTE).toISOString(),
    now: BASE + MINUTE,
    nonceFactory,
  });
  assert.equal(again.id, order.id);

  assert.throws(() => generateChangeOrder({
    charter,
    entryId: "ce_ffffffffffff",
    current: "a", proposed: "b", impact: "c", rollback: "d", costOfNoAction: "e",
    dueAt: new Date(BASE + MINUTE).toISOString(),
  }), (error) => {
    assert.equal(error.code, "charter_not_found");
    assert.equal(error.status, 404);
    return true;
  });
  assert.throws(() => generateChangeOrder({
    charter, entryId: entry.id,
    current: "a", proposed: "b", impact: "c", rollback: "d", costOfNoAction: "e",
    dueAt: new Date(BASE - MINUTE).toISOString(),
  }), CharterError);
  assert.throws(() => generateChangeOrder({
    charter, entryId: entry.id,
    current: "a", proposed: "", impact: "c", rollback: "d", costOfNoAction: "e",
    dueAt: new Date(BASE + MINUTE).toISOString(),
  }), CharterError);
  assert.throws(() => generateChangeOrder({
    charter, entryId: entry.id,
    current: "a", proposed: "b", impact: "c", rollback: "d", costOfNoAction: "e",
    dueAt: "not-a-time",
  }), CharterError);
  // challenge 必须能匹配人类委托人回执格式
  assert.equal(APPROVAL_REPLY_PATTERN.test(`批准 ${order.challenge.id}`), true);
  assert.throws(() => generateChangeOrder({
    charter, entryId: entry.id,
    current: "a", proposed: "b", impact: "c", rollback: "d", costOfNoAction: "e",
    dueAt: new Date(BASE + MINUTE).toISOString(),
    nonceFactory: () => "ZZZZ",
  }), CharterError);
});

function proposeOrder(book, overrides = {}) {
  const charter = baseCharter();
  const entry = charter.entries[0];
  const result = book.propose({
    charter,
    entryId: entry.id,
    current: entry.text,
    proposed: "改法",
    impact: "影响",
    rollback: "回滚",
    costOfNoAction: "维持现状",
    dueAt: new Date(BASE + 120 * MINUTE).toISOString(),
    ...overrides,
  });
  return { result, charter, entry };
}

test("ChangeOrderBook: 提案幂等，重复提案不换 challenge", () => {
  const book = new ChangeOrderBook({ now: () => BASE, nonceFactory });
  const { result, entry } = proposeOrder(book);
  assert.equal(result.created, true);
  assert.equal(result.duplicate, false);
  const again = proposeOrder(book);
  assert.equal(again.result.created, false);
  assert.equal(again.result.duplicate, true);
  assert.equal(again.result.order.id, result.order.id);
  assert.equal(again.result.order.challenge.id, result.order.challenge.id);
  assert.equal(book.size, 1);
  assert.equal(book.pending().length, 1);
  assert.equal(book.approvedFor(entry.id), null);
  assert.deepEqual(book.list({ state: "proposed" }).map((order) => order.id), [result.order.id]);
  assert.equal(book.get("co_ffffffffffff"), null);
});

test("ChangeOrderBook.resolveAck: 批准生效、messageId 幂等、跨单重放 409", () => {
  const book = new ChangeOrderBook({ now: () => BASE, nonceFactory });
  const { result, charter } = proposeOrder(book);
  const order = result.order;

  const approved = book.approve({
    challengeId: order.challenge.id,
    messageId: "msg-1",
    now: BASE + MINUTE,
    proof: "chat:msg-1",
    scopeHash: charter.hash,
    policyVersion: null,
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.duplicate, false);
  assert.equal(approved.order.state, "approved");
  assert.equal(approved.order.challenge.state, "used");
  assert.equal(approved.order.approval.messageId, "msg-1");
  assert.equal(approved.order.approval.proof, "chat:msg-1");
  assert.equal(book.approvedFor(order.decisionRef).id, order.id);
  assert.equal(book.pending().length, 0);

  const duplicate = book.approve({ challengeId: order.challenge.id, messageId: "msg-1", now: BASE + 2 * MINUTE });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.order.state, "approved");

  // 第二条单 + 复用同一 messageId → replay
  const second = proposeOrder(book, { proposed: "另一种改法" }).result.order;
  assert.notEqual(second.id, order.id);
  assert.throws(() => book.approve({
    challengeId: second.challenge.id,
    messageId: "msg-1",
  }), (error) => {
    assert.equal(error.code, "charter_replay");
    assert.equal(error.status, 409);
    assert.equal(error.details.orderId, order.id);
    return true;
  });
  assert.throws(() => book.approve({ challengeId: "ch_ffffffffffffffff", messageId: "msg-9" }), (error) => {
    assert.equal(error.code, "charter_not_found");
    return true;
  });
  assert.throws(() => book.approve({ challengeId: "bad", messageId: "msg-9" }), CharterError);
  assert.throws(() => book.approve({ challengeId: order.challenge.id, messageId: "" }), CharterError);
  assert.throws(() => book.resolveAck({ challengeId: order.challenge.id, messageId: "m", verdict: "maybe" }), CharterError);
});

test("ChangeOrderBook.resolveAck: 过期 410、scope/policyVersion 不一致 409、拒绝后不可再批", () => {
  const book = new ChangeOrderBook({ now: () => BASE, nonceFactory });
  const { result, charter } = proposeOrder(book, { policyVersion: "gov-v1" });
  const order = result.order;

  assert.throws(() => book.approve({
    challengeId: order.challenge.id,
    messageId: "msg-scope",
    scopeHash: sha256("other-charter"),
  }), (error) => {
    assert.equal(error.code, "charter_scope_mismatch");
    assert.equal(error.status, 409);
    return true;
  });
  assert.throws(() => book.approve({
    challengeId: order.challenge.id,
    messageId: "msg-policy",
    policyVersion: "gov-v2",
  }), (error) => {
    assert.equal(error.code, "charter_scope_mismatch");
    return true;
  });

  const late = BASE + CHALLENGE_TTL_MS;
  assert.throws(() => book.approve({
    challengeId: order.challenge.id,
    messageId: "msg-late",
    now: late,
  }), (error) => {
    assert.equal(error.code, "charter_expired");
    assert.equal(error.status, 410);
    return true;
  });
  assert.equal(book.get(order.id).challenge.state, "expired");

  const second = proposeOrder(book, { proposed: "另一改法" }).result.order;
  const rejected = book.reject({ challengeId: second.challenge.id, messageId: "msg-reject", now: BASE + MINUTE });
  assert.equal(rejected.order.state, "rejected");
  assert.equal(rejected.order.rejection.messageId, "msg-reject");
  const afterReject = book.approve({ challengeId: second.challenge.id, messageId: "msg-approve" });
  assert.equal(afterReject.duplicate, true);
  assert.equal(afterReject.order.state, "rejected");

  const third = proposeOrder(book, { proposed: "第三改法" }).result.order;
  assert.throws(() => book.markApplied(third.id), (error) => {
    assert.equal(error.code, "charter_conflict");
    assert.equal(error.status, 409);
    return true;
  });
  assert.throws(() => book.markApplied(second.id), (error) => {
    assert.equal(error.code, "charter_conflict");
    assert.equal(error.details.state, "rejected");
    return true;
  });
});

test("ChangeOrderBook: approved 才能 applied，重复 applied 幂等；expire 到期单", () => {
  const book = new ChangeOrderBook({ now: () => BASE, nonceFactory });
  const { result } = proposeOrder(book);
  const order = result.order;
  book.approve({ challengeId: order.challenge.id, messageId: "msg-1", now: BASE + MINUTE });

  const applied = book.markApplied(order.id, {
    at: BASE + 2 * MINUTE,
    appliedBy: "projectOwner_aaaaaaaaaaaa",
    campaignId: "c-1",
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.duplicate, false);
  assert.equal(applied.order.state, "applied");
  assert.equal(applied.order.appliedBy, "projectOwner_aaaaaaaaaaaa");
  assert.equal(applied.order.appliedCampaignId, "c-1");
  assert.equal(applied.order.appliedAt, new Date(BASE + 2 * MINUTE).toISOString());

  const repeated = book.markApplied(order.id);
  assert.equal(repeated.ok, true);
  assert.equal(repeated.duplicate, true);
  assert.throws(() => book.markApplied("co_ffffffffffff"), CharterError);

  // expire：过了 dueAt 仍 proposed → expired
  const late = proposeOrder(book, { proposed: "另一改法" }).result.order;
  assert.equal(book.expire(BASE + MINUTE), 0);
  assert.equal(book.expire(BASE + 121 * MINUTE), 1);
  assert.equal(book.get(late.id).state, "expired");
  assert.equal(book.get(late.id).challenge.state, "expired");
  assert.equal(book.expire(BASE + 121 * MINUTE), 0);
});

test("ChangeOrderBook: snapshot/fromJSON 往返，非法数据 fail-closed", () => {
  const book = new ChangeOrderBook({ now: () => BASE, nonceFactory });
  const { result } = proposeOrder(book);
  book.approve({ challengeId: result.order.challenge.id, messageId: "msg-1", now: BASE + MINUTE });
  proposeOrder(book, { proposed: "另一改法" });
  const snapshot = JSON.parse(JSON.stringify(book.snapshot()));
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.orders.length, 2);
  assert.equal(snapshot.usedMessages.length, 1);

  const restored = ChangeOrderBook.fromJSON(snapshot, { now: () => BASE + 2 * MINUTE, nonceFactory });
  assert.equal(restored.size, 2);
  assert.equal(restored.get(result.order.id).state, "approved");
  assert.equal(restored.approvedFor(result.order.decisionRef).id, result.order.id);
  const rejectedAgain = restored.approve({ challengeId: result.order.challenge.id, messageId: "msg-1" });
  assert.equal(rejectedAgain.duplicate, true);

  assert.throws(() => ChangeOrderBook.fromJSON({ version: 2, orders: [] }), CharterError);
  assert.throws(() => ChangeOrderBook.fromJSON({
    version: 1,
    orders: [{ ...snapshot.orders[0], state: "bogus" }],
  }), CharterError);
  assert.throws(() => ChangeOrderBook.fromJSON({
    version: 1,
    orders: [{ ...snapshot.orders[0], challenge: { id: "bogus" } }],
  }), CharterError);
  assert.equal(CHANGE_ORDER_STATES.length, 5);
  assert.deepEqual([...CHARTER_ENTRY_KINDS], ["redline", "decision", "convention", "acceptance"]);
});

test("parseApprovalReply: 只认整行中文裁决 + ch_<16hex>", () => {
  const id = "ch_0123456789abcdef";
  assert.deepEqual(parseApprovalReply(`批准 ${id}`), { verdict: "approve", challengeId: id });
  assert.deepEqual(parseApprovalReply(`  同意 ${id}  `), { verdict: "approve", challengeId: id });
  assert.deepEqual(parseApprovalReply(`拒绝 ${id}`), { verdict: "reject", challengeId: id });
  assert.deepEqual(parseApprovalReply(`否决 ${id}`), { verdict: "reject", challengeId: id });
  assert.equal(parseApprovalReply(`附言 批准 ${id}`), null);
  assert.equal(parseApprovalReply(`批准 ${id} 并继续`), null);
  assert.equal(parseApprovalReply("批准 ch_bad"), null);
  assert.equal(parseApprovalReply(null), null);
  assert.equal(parseApprovalReply(42), null);
});

test("changeOrderDuty: 变更单转 duty 入队规格", () => {
  const book = new ChangeOrderBook({ now: () => BASE, nonceFactory });
  const { result } = proposeOrder(book);
  const dutySpec = changeOrderDuty(result.order, { workspaceId: "ws-1", revision: 7 });
  assert.equal(dutySpec.workspaceId, "ws-1");
  assert.equal(dutySpec.campaignId, null);
  assert.equal(dutySpec.kind, "charter.deviation");
  assert.equal(dutySpec.revision, 7);
  assert.equal(dutySpec.payloadHash, result.order.hash);
  assert.deepEqual(dutySpec.payload, { orderId: result.order.id });
  assert.equal(changeOrderDuty(result.order).revision, result.order.issuedSeq);
  assert.throws(() => changeOrderDuty({}), CharterError);
});

test("readCharterSources/buildCharterFromWorkspace: io 可注入，缺文件进 missing", () => {
  const contents = {
    "/repo/AGENTS.md": "# AGENTS.md\n- 不提交凭据\n",
    "/repo/docs/decisions/0001-x.md": "# 0001\n- 决策 A\n",
  };
  const io = {
    existsSync: (path) => path === "/repo/docs/decisions"
      || Object.prototype.hasOwnProperty.call(contents, path),
    readFileSync: (path) => contents[path],
    readdirSync: (path) => {
      assert.equal(path, "/repo/docs/decisions");
      return ["0001-x.md", "notes.txt"];
    },
  };
  const { files, missing } = readCharterSources("/repo", io);
  assert.deepEqual(files.map((file) => file.path), ["AGENTS.md", "docs/decisions/0001-x.md"]);
  assert.deepEqual(missing, ["GOVERNANCE.md"]);

  const { charter, missing: builtMissing } = buildCharterFromWorkspace({
    rootDir: "/repo",
    workspaceId: "ws-1",
    now: BASE,
    io,
  });
  assert.equal(charter.entries.length, 2);
  assert.deepEqual(builtMissing, ["GOVERNANCE.md"]);
  assert.equal(verifyCharter(charter).ok, true);

  const empty = readCharterSources("/repo", {
    existsSync: () => false,
    readFileSync: () => {
      throw new Error("should not read");
    },
    readdirSync: () => [],
  });
  assert.deepEqual(empty.files, []);
  assert.deepEqual(empty.missing, ["AGENTS.md", "GOVERNANCE.md", "docs/decisions"]);
  assert.throws(() => readCharterSources(""), CharterError);
});
