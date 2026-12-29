/**
 * decision-desk.test.js — W65B 决策台只读投影（spec 0020 §3/§4/§6/§7/§8）。
 *
 * 覆盖：标题净化；账本分类白名单（via/actorKind/isHumanDecision）；pending 四桶
 * （sign/ack/decide/accept）与 counts；recentDecisions 全历史扫描（>100 行、旧于末 100
 * 行的人类决策仍返回、self-decided 不计数、limit30、hasMore、scope 过滤）；异步装载/增量
 * append/截断/损坏/seq 回退重建；只读不写文件；5k 行性能冒烟；GET /api/state 集成。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  classifyDecisionLedgerEntry, ClusterEngine, safeShortTitle,
} from "../lib/engine.js";
import { PanelServer } from "../lib/server.js";
import { waitFor } from "./fake-runner.mjs";

const NOW = "2026-12-17T10:00:00.000Z";
const NOW_MS = Date.parse(NOW);

function tempDir(prefix = "ac-desk-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function fakeCtx() {
  return { get: () => null, on: () => {}, effect: () => {} };
}

/** 真实 ClusterEngine + 极简只读 store 桩；账本文件由测试自己摆放。 */
function makeDeskEngine({ ledgerPath = null, campaigns = [], dutyItems = [], now = NOW } = {}) {
  const byId = new Map(campaigns.map((campaign) => [campaign.id, campaign]));
  const store = {
    dir: ledgerPath ? dirname(ledgerPath) : null,
    ledgerPath,
    getCampaign: (id) => byId.get(id) || null,
    get: (id) => byId.get(id) || null,
    listCampaigns: () => campaigns.map((campaign) => ({ id: campaign.id, status: campaign.status })),
  };
  const engine = new ClusterEngine(fakeCtx(), { store, runner: { stats: null }, config: {}, logger: () => {} });
  engine.now = () => new Date(typeof now === "function" ? now() : now);
  engine.duty.list = () => dutyItems;
  return engine;
}

function campaign(over = {}) {
  return {
    id: "c_main",
    objective: "整理季度审计结论",
    status: "awaiting-human",
    stage: "S2",
    taskSpec: { risk: "r2" },
    updatedAt: NOW,
    approvals: [],
    questions: [],
    reports: [],
    nodes: [],
    ...over,
  };
}

/** 账本行生成器：seq 从 1 连续递增；at 按 seq 递增。 */
function ledgerLines() {
  const lines = [];
  return {
    push(kind, payload = {}, extra = {}) {
      const seq = lines.length + 1;
      lines.push(JSON.stringify({
        seq,
        at: new Date(Date.UTC(2026, 11, 1, 0, 0, 0) + seq * 1000).toISOString(),
        kind,
        campaignId: extra.campaignId || "c_main",
        payload,
        hash: `hash-${seq}`,
        prevHash: `hash-${seq - 1}`,
        ...(extra.raw || {}),
      }));
      return seq;
    },
    text() { return `${lines.join("\n")}\n`; },
    get length() { return lines.length; },
  };
}

async function warmed(engine, options = {}) {
  const first = engine.getDecisionDesk(options);
  if (!first.ready) await waitFor(() => engine.getDecisionDesk(options).ready === true, { timeoutMs: 3000, label: "decisionDesk ready" });
  return engine.getDecisionDesk(options);
}

function collectKeys(value, acc = new Set()) {
  if (Array.isArray(value)) { for (const item of value) collectKeys(item, acc); return acc; }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) { acc.add(key); collectKeys(item, acc); }
  }
  return acc;
}

// ---------------------------------------------------------------------------
// 1. 标题净化
// ---------------------------------------------------------------------------

test("safeShortTitle：控制符/零宽/换行折叠、URL/路径/会话/密钥剥除、≤40 显示宽、空兜底", () => {
  assert.equal(safeShortTitle("  季度\n审计\t结论  "), "季度 审计 结论");
  assert.equal(safeShortTitle("季度\u200b审计\u202e结论\u0000"), "季度审计结论");
  assert.equal(safeShortTitle(""), "未命名任务");
  assert.equal(safeShortTitle("   \n\t "), "未命名任务");
  assert.equal(safeShortTitle(null), "未命名任务");
  assert.equal(safeShortTitle("https://evil.example/path?token=abc"), "未命名任务");
  assert.equal(safeShortTitle("见 https://example.com/a?x=1 的结论"), "见 的结论");

  const dirty = "复盘 /Users/alice/Desktop/secret.md 与 ~/notes/a.txt 及 C:\\Users\\alice\\x.txt 还有 session-abc123def 和 sk-1234567890abcdef 与 ghp_abcdefgh1234 以及 c_20261217abcdef 结束";
  const clean = safeShortTitle(dirty);
  for (const leaked of ["Users", "alice", "secret.md", "~/", "C:\\", "session-abc", "sk-1234", "ghp_", "c_2026"]) {
    assert.equal(clean.includes(leaked), false, `标题不应包含 ${leaked}: ${clean}`);
  }
  assert.equal(clean.includes("\n"), false);
  // 红队 P0-1：中文紧邻的绝对路径、相对路径、真实 campaignId 样式、全角路径、紧邻密钥。
  const zhAbs = safeShortTitle("读取/Users/alice/company-secret/roadmap.txt 后汇报");
  assert.equal(zhAbs, "后汇报");
  for (const leaked of ["读取/", "Users", "alice", "company-secret", "roadmap"]) assert.equal(zhAbs.includes(leaked), false, `中文紧邻路径泄露 ${leaked}: ${zhAbs}`);
  assert.equal(safeShortTitle("读取../agent-cluster-governance/secret.txt"), "未命名任务");
  for (const leaked of ["agent-cluster-governance", "secret.txt", ".."]) assert.equal(safeShortTitle("读取../agent-cluster-governance/secret.txt").includes(leaked), false);
  assert.equal(safeShortTitle("读取\uFF0FUsers\uFF0Falice\uFF0Fsecret.txt 后汇报"), "后汇报", "全角斜杠经 NFKC 后同样剥除");
  const idLeak = "请处理 c20261217100941-13d032 事项";
  assert.equal(safeShortTitle(idLeak), "请处理 事项");
  assert.equal(safeShortTitle(idLeak).includes("c2026"), false);
  assert.equal(safeShortTitle(idLeak).includes("13d032"), false);
  assert.equal(safeShortTitle("密文sk-1234567890abcdef结尾"), "密文 结尾", "密钥样式紧邻中文也剥除");
  assert.equal(safeShortTitle("token=SECRETVALUE 正常文本"), "正常文本");
  assert.equal(safeShortTitle("mailto:alice@example.com 联系"), "联系");
  // 任何含斜杠/反斜杠/~ 的片段一律按路径整段替换（宁可过度脱敏）。
  assert.equal(safeShortTitle("审批/拒绝 方案"), "方案");

  const long = safeShortTitle("超".repeat(30));
  assert.equal(long.endsWith("…"), true);
  assert.equal(long.length, 20); // 19 个全角字 + 省略号 = 39 显示列
  assert.ok(long.length <= 40);
  const ascii = safeShortTitle("A".repeat(100));
  assert.equal(ascii.length, 40);
  assert.equal(ascii.endsWith("…"), true);
});

// ---------------------------------------------------------------------------
// 2. 账本分类纯函数
// ---------------------------------------------------------------------------

test("classifyDecisionLedgerEntry：human/legacy/self/unknown 分类与白名单", () => {
  const base = { seq: 1, at: NOW, campaignId: "c_main" };
  const title = "季度复盘 /Users/alice/Desktop/x.md session-secret-123 sk-CANARYTITLEBODY123456";
  const CANARIES = [
    "CANARY_SCOPE", "CANARY_ANSWER", "CANARY_TEXT", "CANARY_OBJECTIVE", "CANARY_APPROVER",
    "CANARY_EVIDENCE", "CANARY_PRINCIPAL", "/Users/alice", "session-c", "CANARYTITLEBODY",
  ];
  const payloadCanaries = {
    scope: { secret: "CANARY_SCOPE" }, answer: "CANARY_ANSWER", text: "CANARY_TEXT", objective: "CANARY_OBJECTIVE",
    principalId: "CANARY_PRINCIPAL", sessionId: "session-CANARY_PRINCIPAL", messageId: "CANARY_PRINCIPAL",
    evidenceHash: "CANARY_EVIDENCE", reason: "CANARY_TEXT", path: "/Users/alice/CANARY_SCOPE",
  };
  const check = (item) => {
    const allowed = new Set(["seq", "at", "kind", "campaignId", "title", "result", "actorKind", "via", "isHumanDecision", "risk"]);
    for (const key of Object.keys(item)) assert.ok(allowed.has(key), `非白名单字段 ${key}`);
    const text = JSON.stringify(item);
    for (const leak of CANARIES) assert.equal(text.includes(leak), false, `泄露 ${leak}: ${text}`);
    for (const leak of ["scope", "answer", "objective", "sessionId", "messageId", "evidenceHash"]) {
      assert.equal(text.includes(`"${leak}"`), false, `泄露字段名 ${leak}`);
    }
    return item;
  };

  // approval.granted：新格式 actor human（panel）
  let item = check(classifyDecisionLedgerEntry({ ...base, kind: "approval.granted", payload: { risk: "r3", approver: "owner:local", actor: { kind: "human", origin: "panel", principalId: "owner:local" }, ...payloadCanaries } }, title));
  assert.deepEqual([item.kind, item.result, item.actorKind, item.via, item.isHumanDecision, item.risk], ["approval", "approved", "human", "panel", true, "r3"]);
  assert.equal(item.title.includes("CANARY"), false);
  // 旧格式无 actor、approver 明确 human → legacy（仍算人类决策）
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "approval.granted", payload: { risk: "r2", approver: "human", ...payloadCanaries } }, title));
  assert.deepEqual([item.actorKind, item.via, item.isHumanDecision, item.result], ["human", "legacy", true, "approved"]);
  // 伪造 approver 但 actor 是 agent → unknown，不算人类
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "approval.granted", payload: { approver: "human", actor: { kind: "agent", origin: "tool" } } }, title));
  assert.deepEqual([item.actorKind, item.via, item.isHumanDecision], ["unknown", "unknown", false]);
  // 缺失 actor/approver → unknown
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "approval.granted", payload: { risk: "r2" } }, title));
  assert.deepEqual([item.actorKind, item.via, item.isHumanDecision], ["unknown", "unknown", false]);
  // selfDecided 即使无 actor 也不算人类
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "approval.granted", payload: { approver: "human", selfDecided: true } }, title));
  assert.equal(item.isHumanDecision, false);

  // approval.self-decided：项目负责人自决 / system；永远不算人类
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "approval.self-decided", payload: { approver: "self:supervisor", risk: "r2", ...payloadCanaries } }, title));
  assert.deepEqual([item.kind, item.result, item.actorKind, item.via, item.isHumanDecision], ["approval", "self-decided", "projectOwner", "self", false]);
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "approval.self-decided", payload: { approver: "system:supervisor", actor: { kind: "integration", origin: "system" } } }, title));
  assert.deepEqual([item.actorKind, item.via, item.isHumanDecision], ["system", "self", false]);

  // question.answered：人类（无 actor 的 legacy 人类 principal）、代理（projectOwner/self）、未知
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "question.answered", payload: { questionId: "q1", by: "human", answer: "CANARY_ANSWER", ...payloadCanaries } }, title));
  assert.deepEqual([item.kind, item.result, item.actorKind, item.via, item.isHumanDecision], ["question", "answered", "human", "panel", true]);
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "question.answered", payload: { by: "owner:local", effect: "revise", answer: "CANARY_ANSWER" } }, title));
  assert.deepEqual([item.result, item.actorKind, item.via, item.isHumanDecision], ["revised", "human", "panel", true]);
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "question.answered", payload: { by: "agent:supervisor-1", effect: "approve" } }, title));
  assert.deepEqual([item.result, item.actorKind, item.via, item.isHumanDecision], ["approved", "projectOwner", "self", false]);
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "question.answered", payload: { by: "system:supervisor", effect: "abandon" } }, title));
  assert.deepEqual([item.result, item.actorKind, item.via, item.isHumanDecision], ["abandoned", "system", "self", false]);
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "question.answered", payload: { by: "mystery-principal", effect: "approve" } }, title));
  assert.deepEqual([item.result, item.actorKind, item.via, item.isHumanDecision], ["approved", "unknown", "unknown", false]);
  // actor 优先：agent actor 即使 by=human 也不认；human actor 即使 by=agent 也认。
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "question.answered", payload: { by: "human", actor: { kind: "agent", principalId: "agent:x" } } }, title));
  assert.equal(item.isHumanDecision, false);
  assert.deepEqual([item.actorKind, item.via], ["projectOwner", "self"]);
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "question.answered", payload: { by: "agent:x", actor: { kind: "human", origin: "panel", principalId: "owner:local" }, effect: "approve" } }, title));
  assert.deepEqual([item.isHumanDecision, item.actorKind, item.via, item.result], [true, "human", "panel", "approved"]);

  // campaign.report.acked：会话证据 / 人类 principal / 未知
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "campaign.report.acked", payload: { reportId: "rep-1", ackBy: "owner:local", via: "panel" } }, title));
  assert.deepEqual([item.kind, item.result, item.actorKind, item.via, item.isHumanDecision], ["report", "acked", "human", "panel", true]);
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "campaign.report.acked", payload: { ackBy: "human:message:m-1", via: "conversation", messageId: "CANARY_PRINCIPAL" } }, title));
  assert.deepEqual([item.actorKind, item.via, item.isHumanDecision], ["human", "conversation", true]);
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "campaign.report.acked", payload: { ackBy: "human:message:m-2" } }, title));
  assert.equal(item.via, "conversation");
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "campaign.report.acked", payload: { ackBy: "agent:project-owner-1" } }, title));
  assert.deepEqual([item.actorKind, item.via, item.isHumanDecision], ["unknown", "unknown", false]);
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "campaign.report.acked", payload: { ackBy: "user:local" } }, title));
  assert.deepEqual([item.actorKind, item.via, item.isHumanDecision], ["unknown", "unknown", false]);

  // campaign.accepted / rejected：无 messageId 的人类 → panel；有 messageId + 人类 → conversation。
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "campaign.accepted", payload: { by: "owner:local", messageId: null, ackNonce: "CANARY_PRINCIPAL" } }, title));
  assert.deepEqual([item.kind, item.result, item.actorKind, item.via, item.isHumanDecision], ["delivery", "accepted", "human", "panel", true]);
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "campaign.accepted", payload: { by: "user:local", messageId: "native-msg-9", acceptedAt: NOW } }, title));
  assert.deepEqual([item.result, item.actorKind, item.via, item.isHumanDecision], ["accepted", "human", "conversation", true]);
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "campaign.rejected", payload: { by: "owner:local", messageId: "native-msg-10", reason: "CANARY_TEXT" } }, title));
  assert.deepEqual([item.kind, item.result, item.actorKind, item.via, item.isHumanDecision], ["delivery", "rejected", "human", "conversation", true]);
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "campaign.accepted", payload: { by: "user:local", messageId: null } }, title));
  assert.deepEqual([item.actorKind, item.via, item.isHumanDecision], ["unknown", "unknown", false]);
  item = check(classifyDecisionLedgerEntry({ ...base, kind: "campaign.rejected", payload: { by: "agent:project-owner-1", messageId: "m-11" } }, title));
  assert.deepEqual([item.actorKind, item.via, item.isHumanDecision], ["unknown", "unknown", false]);

  // 非决策事件 / 非法条目 → null
  for (const kind of ["campaign.started", "node.completed", "approval.self-decided-rejected", "campaign.delivered", "constraint.updated"]) {
    assert.equal(classifyDecisionLedgerEntry({ ...base, kind, payload: {} }, title), null, kind);
  }
  assert.equal(classifyDecisionLedgerEntry(null, title), null);
  assert.equal(classifyDecisionLedgerEntry({ ...base, seq: 0, kind: "approval.granted", payload: {} }, title), null);
  assert.equal(classifyDecisionLedgerEntry({ ...base, seq: 1.5, kind: "approval.granted", payload: {} }, title), null);
  assert.equal(classifyDecisionLedgerEntry({ seq: 1, at: NOW, campaignId: "c_main", kind: "approval.granted" }, { objective: "对象形式标题" }).title, "对象形式标题");
});

// ---------------------------------------------------------------------------
// 3. pending 四桶
// ---------------------------------------------------------------------------

test("getDecisionDesk pending：四桶、counts、终态/过期/superseded 排除、ackUnblocks/escalated", async () => {
  const tmp = tempDir();
  try {
    const cSign = campaign({
      id: "c_sign",
      status: "awaiting-human",
      objective: "读取/Users/alice/company-secret/roadmap.txt 后汇报 c20261217100941-13d032 读取../agent-cluster-governance/secret.txt",
      taskSpec: { risk: "r2" },
      nodes: [{ id: "u-r3", status: "deferred", risk: "r3" }, { id: "u-r1", status: "deferred", risk: "r1" }],
      approvals: [
        { requestId: "req-r3", state: "pending", risk: "r3", expiresAt: NOW_MS + 3_600_000, approver: "owner:local", scope: { secret: "CANARY_SCOPE" }, answer: "CANARY_ANSWER" },
        { requestId: "req-r2", state: "pending", risk: "r2", scope: { canary: "CANARY_SCOPE" } },
        { requestId: "req-norisk", state: "pending" },
        { requestId: "req-expired", state: "pending", risk: "r3", expiresAt: NOW_MS - 1000 },
        { requestId: "req-grant", state: "grant", risk: "r3" },
        { requestId: "req-rejected", state: "rejected", risk: "r3" },
        { requestId: "req-cancelled", state: "cancelled", risk: "r3" },
      ],
      questions: [
        { id: "q-deferral", state: "open", text: "CANARY_TEXT 是否延期", deferral: true, reversible: true, options: [{ id: "o1", label: "继续", effect: "approve" }] },
        { id: "q-irrev", state: "open", text: "CANARY_TEXT 不可逆", reversible: false, options: [{ id: "o1", label: "批准", effect: "approve" }] },
        { id: "q-r3target", state: "open", text: "显式目标", reversible: true, deferredTargets: ["u-r3"], options: [{ id: "o1", label: "批准", effect: "approve" }] },
        { id: "q-r3default", state: "open", text: "缺省全部 deferred 目标", reversible: true, options: [{ id: "o1", label: "批准", effect: "approve" }] },
        { id: "q-norev", state: "open", text: "旧问题缺 reversible" },
        {
          id: "q-normal", state: "open", text: "请选择 CANARY_TEXT", reversible: true, deferredTargets: ["u-r1"],
          options: [
            { id: "o1", label: "读取/Users/alice/company-secret/roadmap.txt 后汇报 c20261217100941-13d032 读取../agent-cluster-governance/secret.txt 方案A", effect: "approve" },
            { id: "bad id\u202e", label: "调整\u200b预算 https://canary.example/label?k=CANARY_LABEL", effect: "revise" },
            { id: "o3", label: "放弃", effect: "abandon" },
          ],
        },
        { id: "q-emptyopts", state: "open", text: "无选项", reversible: true, deferredTargets: ["u-r1"], options: [] },
        { id: "q-dl", state: "open", text: "有截止", reversible: true, deferredTargets: ["u-r1"], expiresAt: NOW_MS + 5000, options: [{ id: "o1", label: "同意", effect: "approve" }] },
        { id: "q-expired", state: "open", text: "已过期", reversible: true, expiresAt: NOW_MS - 1, options: [{ id: "o1", label: "同意", effect: "approve" }] },
        { id: "q-answered", state: "answered", text: "已回答", reversible: true },
        { id: "q-deferred", state: "deferred", text: "非 open 状态", reversible: true },
      ],
    });
    const cFinal = campaign({
      id: "c_final",
      status: "blocked",
      blocked: { code: "finalize_blocked", reason: "CANARY_BLOCK_REASON" },
      taskSpec: { risk: "r2" },
      reports: [
        { id: "r385", kind: "p0", requiresAck: true, ackState: "gate-blocked", ackDeadline: new Date(NOW_MS + 600_000).toISOString(), text: "CANARY_REPORT_TEXT", ackNonce: "CANARY_NONCE" },
        { id: "r385b", kind: "p0", requiresAck: true, ackState: "gate-blocked" },
        { id: "r-final-acked", kind: "p0", requiresAck: true, ackState: "acked" },
        { id: "r-final-super", kind: "p0", requiresAck: true, ackState: "superseded" },
        { id: "r-final-nonp0", kind: "decision", requiresAck: true, ackState: "unacked" },
        { id: "r-final-legacy-noack", kind: "p0", requiresAck: true },
        { id: "r-final-null-noack", kind: "p0", requiresAck: false, ackState: null },
        { id: "r-final-missing-noack", kind: "p0" },
        { id: "r-final-null-req", kind: "p0", requiresAck: true, ackState: null },
      ],
    });
    const cGate = campaign({
      id: "c_gate",
      status: "blocked",
      blocked: { code: "report_gate" }, // BLOCK_CODES.REPORT_GATE（真实引擎码值）
      taskSpec: { risk: "r1" },
      reports: [
        { id: "g-gate-blocked", kind: "p0", requiresAck: false, ackState: "gate-blocked", ackDeadline: "2026-12-17T09:00:00.000Z" },
        { id: "g-unacked-req", kind: "p0", requiresAck: true, ackState: "unacked", ackDeadline: "2026-12-01T00:00:00.000Z" },
        { id: "g-unacked-noreq", kind: "p0", requiresAck: false, ackState: "unacked" },
        { id: "g-acked", kind: "p0", requiresAck: true, ackState: "acked" },
        { id: "g-superseded", kind: "p0", requiresAck: true, ackState: "superseded" },
        { id: "g-other", kind: "p0", requiresAck: true, ackState: "weird" },
        { id: "g-info", kind: "decision", requiresAck: true, ackState: "unacked" },
      ],
    });
    const cDelivered = campaign({
      id: "c_delivered", status: "delivered", objective: "交付待验收 /Users/alice/x.md 报告",
      delivery: { state: "delivered", deliveredAt: "2026-12-16T08:00:00.000Z", evidenceHash: "CANARY_EVIDENCE_HASH", acceptedBy: null },
    });
    const cAccepted = campaign({ id: "c_accepted", status: "delivered", objective: "已验收", delivery: { state: "accepted", deliveredAt: "2026-12-15T08:00:00.000Z" } });
    const cRejected = campaign({ id: "c_rejected", status: "planned", objective: "已拒收", delivery: { state: "rejected", deliveredAt: "2026-12-15T08:00:00.000Z" } });
    const cTerminal = campaign({
      id: "c_terminal", status: "completed", objective: "终态残留",
      approvals: [{ requestId: "req-term", state: "pending", risk: "r3" }],
      questions: [{ id: "q-term", state: "open", reversible: true }],
      reports: [{ id: "r-term", kind: "p0", requiresAck: true, ackState: "unacked" }],
      delivery: { state: "delivered", deliveredAt: "2026-12-14T08:00:00.000Z" },
    });
    const cEscFallback = campaign({
      id: "c_esc_fallback", status: "blocked", blocked: { code: "no_progress" }, objective: "旧 duty 无 payload 兜底",
      reports: [
        { id: "e-req", kind: "p0", requiresAck: true, ackState: "unacked" },
        { id: "e-old", kind: "p0" },
      ],
    });
    const dutyItems = [
      { id: "duty-gate", campaignId: "c_gate", kind: "p0.unacked", state: "escalated", payload: { reportId: "g-gate-blocked" }, payloadHash: "CANARY_DUTY" },
      { id: "duty-final", campaignId: "c_final", kind: "p0.unacked", state: "frozen", payload: { reportId: "r385" }, payloadHash: "CANARY_DUTY" },
      { id: "duty-fallback", campaignId: "c_esc_fallback", kind: "p0.unacked", state: "escalated", payloadHash: "CANARY_DUTY" },
    ];
    const engine = makeDeskEngine({ ledgerPath: join(tmp.dir, "ledger.jsonl"), campaigns: [cSign, cFinal, cGate, cDelivered, cAccepted, cRejected, cTerminal, cEscFallback], dutyItems });
    writeFileSync(join(tmp.dir, "ledger.jsonl"), "", "utf8");

    const desk = engine.getDecisionDesk({ scope: "all" });
    assert.equal(desk.version, 1);
    assert.equal(desk.scope, "all");
    assert.equal(desk.generatedAt, NOW);
    assert.equal(desk.recentLimit, 30);
    const { sign, ack, decide, accept } = desk.pending;

    // counts 与各桶长度一致，actionable 为四桶之和。
    assert.deepEqual(desk.counts, { sign: 6, ack: 11, decide: 5, accept: 1, actionable: 23 });
    assert.equal(sign.length, 6);
    assert.equal(ack.length, 11);
    assert.equal(decide.length, 5);
    assert.equal(accept.length, 1);

    // 所有条目：key 为稳定 16 位 hex、唯一、不含原始 id；字段白名单；无 canary。
    const all = [...sign, ...ack, ...decide, ...accept];
    const keys = new Set(all.map((item) => item.key));
    assert.equal(keys.size, all.length, "key 必须唯一");
    for (const item of all) {
      assert.match(item.key, /^[0-9a-f]{16}$/);
      assert.equal(item.key.includes(item.campaignId), false);
      assert.equal(item.actionable, true);
      assert.equal(item.title.includes("CANARY"), false);
    }
    const serialized = JSON.stringify(desk.pending);
    for (const leak of ["CANARY_SCOPE", "CANARY_ANSWER", "CANARY_TEXT", "CANARY_BLOCK_REASON", "CANARY_REPORT_TEXT", "CANARY_NONCE", "CANARY_EVIDENCE_HASH", "CANARY_DUTY", "CANARY_LABEL", "/Users/alice", "session-canary", "company-secret", "roadmap.txt", "c20261217100941-13d032", "agent-cluster-governance", "secret.txt"]) {
      assert.equal(serialized.includes(leak), false, `pending 泄露 ${leak}`);
    }
    const allowedKeys = new Set([
      "key", "campaignId", "kind", "itemId", "title", "whyCode", "risk", "deadline", "actionable", "requestId",
      "canConversationDraft", "reversible", "options", "reportId", "ackState", "requiresAck", "escalated",
      "ackUnblocks", "deliveredAt", "label", "value",
    ]);
    for (const key of collectKeys([...sign, ...ack, ...decide, ...accept])) assert.ok(allowedKeys.has(key), `非白名单 pending 字段 ${key}`);

    // sign：r3 审批在最前，其余签字的审批/问题按原因进入；一律不可对话草稿。
    assert.equal(sign[0].itemId, "req-r3");
    assert.deepEqual([sign[0].kind, sign[0].campaignId, sign[0].whyCode, sign[0].risk, sign[0].requestId, sign[0].canConversationDraft], ["approval", "c_sign", "irreversible-sign", "r3", "req-r3", false]);
    // pending.title 与 options[].label 走同一净化核心：中文紧邻绝对/相对路径与 campaignId 样式均不泄漏。
    assert.equal(sign[0].title, "后汇报");
    assert.equal(sign.slice(0, 6).every((item) => item.title === "后汇报"), true);
    assert.equal(sign[0].deadline, new Date(NOW_MS + 3_600_000).toISOString());
    const signQuestions = sign.filter((item) => item.kind === "question");
    assert.deepEqual(signQuestions.map((item) => item.itemId).sort(), ["q-deferral", "q-irrev", "q-norev", "q-r3default", "q-r3target"]);
    for (const item of signQuestions) {
      assert.equal(item.whyCode, "irreversible-sign");
      assert.equal(item.canConversationDraft, false);
      assert.equal("options" in item, false, "签字问题不透出 options");
    }
    assert.equal(sign.some((item) => item.itemId === "q-expired" || item.itemId === "q-answered" || item.itemId === "q-deferred"), false);

    // decide：普通审批 + 普通问题；过期/deferred 状态排除。
    const decideApprovals = decide.filter((item) => item.kind === "approval");
    assert.deepEqual(decideApprovals.map((item) => item.itemId).sort(), ["req-norisk", "req-r2"]);
    for (const item of decideApprovals) {
      assert.equal(item.whyCode, "approval-pending");
      assert.equal(item.risk, "r2");
      assert.equal(item.canConversationDraft, false);
      assert.equal("deadline" in item, false);
    }
    const decideQuestions = decide.filter((item) => item.kind === "question");
    assert.deepEqual(decideQuestions.map((item) => item.itemId).sort(), ["q-dl", "q-emptyopts", "q-normal"]);
    const qNormal = decideQuestions.find((item) => item.itemId === "q-normal");
    assert.equal(qNormal.whyCode, "question-open");
    assert.equal(qNormal.reversible, true);
    assert.equal(qNormal.canConversationDraft, true);
    assert.equal(qNormal.options.length, 3);
    assert.equal(qNormal.options[0].value, "o1");
    assert.equal(qNormal.options[0].label, "后汇报 方案A");
    for (const leaked of ["读取/", "Users", "alice", "company-secret", "roadmap", "c20261217100941", "13d032", "agent-cluster-governance", "secret.txt"]) {
      assert.equal(qNormal.options[0].label.includes(leaked), false, `option label 泄露 ${leaked}`);
    }
    assert.equal(qNormal.options[1].value, "revise", "不安全 id 回退到受控 effect 值");
    assert.equal(qNormal.options[1].label.includes("\u200b"), false);
    assert.equal(qNormal.options[1].label.includes("CANARY_LABEL"), false);
    assert.equal(qNormal.options[1].label.includes("canary.example"), false);
    assert.equal(qNormal.options[2].value, "o3");
    const qEmpty = decideQuestions.find((item) => item.itemId === "q-emptyopts");
    assert.equal(qEmpty.canConversationDraft, false);
    assert.deepEqual(qEmpty.options, []);
    const qDl = decideQuestions.find((item) => item.itemId === "q-dl");
    assert.equal(qDl.deadline, new Date(NOW_MS + 5000).toISOString());
    assert.equal(qDl.canConversationDraft, true);

    // ack：gate-blocked 即使不在 duty 也进；过期 unacked+requiresAck 仍列出且有 deadline；
    // 真正旧 P0（连 requiresAck/ackState 都没有）也进；acked/superseded/未知状态排除。
    // ackUnblocks 只对「本条 gate-blocked 且 campaign.blocked.code=REPORT_GATE」为真；
    // escalated 只读 duty：payload.reportId 存在时精确匹配，缺 payload 才退 campaign 级。
    const byReport = new Map(ack.map((item) => [item.reportId, item]));
    assert.deepEqual([...byReport.keys()].sort(), [
      "e-old", "e-req", "g-gate-blocked", "g-unacked-noreq", "g-unacked-req", "r-final-legacy-noack",
      "r-final-missing-noack", "r-final-null-noack", "r-final-null-req", "r385", "r385b",
    ]);
    const r385 = byReport.get("r385");
    assert.deepEqual([r385.campaignId, r385.kind, r385.itemId, r385.whyCode, r385.ackState, r385.requiresAck, r385.escalated, r385.ackUnblocks], ["c_final", "ack", "r385", "p0-ack", "gate-blocked", true, true, false]);
    assert.equal(r385.deadline, new Date(NOW_MS + 600_000).toISOString());
    const r385b = byReport.get("r385b");
    assert.equal("deadline" in r385b, false);
    assert.equal(r385b.ackUnblocks, false);
    assert.equal(r385b.escalated, false, "同单只有 r385 被 duty payload.reportId 点名升级");
    for (const [id, requiresAck] of [["r-final-legacy-noack", true], ["r-final-null-req", true], ["r-final-null-noack", false], ["r-final-missing-noack", false]]) {
      assert.equal(byReport.get(id).ackState, null, `${id} 缺 ackState 记为 null 并列出`);
      assert.equal(byReport.get(id).requiresAck, requiresAck);
      assert.equal(byReport.get(id).ackUnblocks, false);
      assert.equal(byReport.get(id).escalated, false);
    }
    const gBlocked = byReport.get("g-gate-blocked");
    assert.deepEqual([gBlocked.campaignId, gBlocked.ackState, gBlocked.requiresAck, gBlocked.escalated, gBlocked.ackUnblocks], ["c_gate", "gate-blocked", false, true, true]);
    assert.equal(gBlocked.deadline, "2026-12-17T09:00:00.000Z");
    const gUnackedReq = byReport.get("g-unacked-req");
    assert.deepEqual([gUnackedReq.ackState, gUnackedReq.requiresAck, gUnackedReq.escalated, gUnackedReq.ackUnblocks], ["unacked", true, false, false]);
    assert.equal(gUnackedReq.deadline, "2026-12-01T00:00:00.000Z", "过期仍未确认的 P0 仍列出真实 deadline");
    const gUnackedNoReq = byReport.get("g-unacked-noreq");
    assert.deepEqual([gUnackedNoReq.ackState, gUnackedNoReq.requiresAck, gUnackedNoReq.escalated, gUnackedNoReq.ackUnblocks], ["unacked", false, false, false]);
    // 同单多条 P0：只有 r-gate（gate-blocked 且 REPORT_GATE）能清闸；同单 unacked 条不标 true。
    assert.deepEqual(ack.filter((item) => item.ackUnblocks).map((item) => item.reportId), ["g-gate-blocked"]);
    assert.equal(ack[0].reportId, "g-gate-blocked", "唯一可解闸条目排最前");
    // duty payload.reportId 精确匹配：c_gate 只有 g-gate-blocked 升级；c_final 只有 r385（frozen）升级。
    assert.deepEqual(ack.filter((item) => item.escalated).map((item) => item.reportId).sort(), ["e-old", "e-req", "g-gate-blocked", "r385"]);
    // 缺 payload 的旧 duty 退 campaign 级：c_esc_fallback 两条旧 P0 全部升级。
    for (const id of ["e-req", "e-old"]) {
      assert.equal(byReport.get(id).ackState, id === "e-req" ? "unacked" : null);
      assert.equal(byReport.get(id).requiresAck, id === "e-req");
      assert.equal(byReport.get(id).escalated, true);
      assert.equal(byReport.get(id).ackUnblocks, false);
    }

    // accept：delivered 待验收进；accepted/rejected/终态不进。
    assert.equal(accept.length, 1);
    assert.deepEqual([accept[0].campaignId, accept[0].kind, accept[0].itemId, accept[0].whyCode, accept[0].deadline, accept[0].deliveredAt], ["c_delivered", "accept", "delivery", "delivery-pending", null, "2026-12-16T08:00:00.000Z"]);
    assert.equal(accept[0].title.includes("alice"), false);

    // 纯读：重复调用结果稳定（不消耗 duty、不改 campaign）。
    const again = engine.getDecisionDesk({ scope: "all" });
    assert.deepEqual(again.counts, desk.counts);
    assert.deepEqual(again.pending, desk.pending);
    assert.deepEqual(dutyItems[0], { id: "duty-gate", campaignId: "c_gate", kind: "p0.unacked", state: "escalated", payload: { reportId: "g-gate-blocked" }, payloadHash: "CANARY_DUTY" });
    assert.equal(cSign.approvals[0].state, "pending");
    assert.equal(cSign.questions[0].state, "open");
  } finally {
    tmp.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. recentDecisions：全历史扫描与分类
// ---------------------------------------------------------------------------

test("recentDecisions：>100 行后仍返回旧人类决策，self/unknown 不计数，new→old、limit30、hasMore、白名单", async () => {
  const tmp = tempDir();
  try {
    const ledgerPath = join(tmp.dir, "ledger.jsonl");
    const cMain = campaign({
      id: "c_main", status: "running", objective: "读取/Users/alice/company-secret/roadmap.txt 后汇报 c20261217100941-13d032 读取../agent-cluster-governance/secret.txt 季度复盘 /Users/alice/Desktop/secret.md session-secret-9 sk-CANARYOBJECTIVE123456 https://evil.example/x",
    });
    const cOther = campaign({ id: "c_other", status: "completed", objective: "另一个任务" });
    const L = ledgerLines();
    const canaries = {
      scope: { canary: "CANARY_SCOPE" }, answer: "CANARY_ANSWER", text: "CANARY_TEXT", objective: "CANARY_OBJECTIVE",
      approver: "CANARY_APPROVER", sessionId: "session-CANARY_SESSION", messageId: "CANARY_MSG", evidenceHash: "CANARY_EVIDENCE",
      path: "/Users/alice/CANARY_PATH",
    };
    const humanPanelActor = { kind: "human", origin: "panel", principalId: "owner:local" };

    // 最旧的 6 条人类决策（在末尾 100 行之外，仍必须返回）。
    const oldSeqs = [];
    oldSeqs.push(L.push("approval.granted", { ...canaries, risk: "r2", approver: "human" })); // legacy approved
    oldSeqs.push(L.push("question.answered", { questionId: "q-old", by: "human", answer: "CANARY_ANSWER", ...canaries })); // answered
    oldSeqs.push(L.push("campaign.report.acked", { reportId: "rep-old", ackBy: "owner:local", ...canaries })); // panel acked
    oldSeqs.push(L.push("campaign.accepted", { ...canaries, by: "owner:local", messageId: null, ackNonce: "CANARY_N" })); // panel accepted
    oldSeqs.push(L.push("campaign.report.acked", { reportId: "rep-old2", ackBy: "human:message:m-1", via: "conversation", ...canaries })); // conversation acked
    oldSeqs.push(L.push("campaign.rejected", { by: "user:local", messageId: "native-msg-2", reason: "CANARY_TEXT", ...canaries })); // conversation rejected
    // 不计入人类的历史噪音：self-decided(projectOwner)、伪造 granted actor、agent 代答。
    L.push("approval.self-decided", { risk: "r2", approver: "self:supervisor", selfDecided: true, ...canaries });
    L.push("approval.granted", { risk: "r2", approver: "human", actor: { kind: "agent", origin: "tool", principalId: "agent:x" } });
    L.push("question.answered", { questionId: "q-agent", by: "agent:project-owner-1", effect: "approve", ...canaries });
    // 大量非决策噪音。
    for (let i = 0; i < 51; i += 1) L.push("node.completed", { nodeId: `u${i}`, text: "CANARY_TEXT", path: "/Users/alice/CANARY_PATH" });
    // 中间一条其他 campaign 的人类决策（用于 scope 过滤）。
    const otherSeq = L.push("approval.granted", { risk: "r2", approver: "owner:local", actor: humanPanelActor }, { campaignId: "c_other" });
    for (let i = 0; i < 69; i += 1) L.push("campaign.started", { objective: "CANARY_OBJECTIVE", sessionId: "session-CANARY_SESSION" });
    // 靠近末尾的 5 条人类决策 + 若干非人类。
    const recentSeqs = [];
    recentSeqs.push(L.push("approval.granted", { risk: "r3", approver: "owner:local", actor: humanPanelActor, scope: { canary: "CANARY_SCOPE" }, challenge: "CANARY_CHALLENGE" }));
    recentSeqs.push(L.push("question.answered", { questionId: "q-new", by: "owner:local", effect: "revise", answer: "CANARY_ANSWER", ...canaries }));
    recentSeqs.push(L.push("campaign.report.acked", { reportId: "rep-new", ackBy: "human:message:m-3", via: "conversation", messageId: "CANARY_MSG" }));
    recentSeqs.push(L.push("campaign.accepted", { by: "user:local", messageId: "native-msg-9", ackNonce: "CANARY_N", acceptedAt: NOW }));
    recentSeqs.push(L.push("campaign.rejected", { by: "owner:local", messageId: null, reason: "CANARY_TEXT" }));
    L.push("approval.self-decided", { risk: "r2", approver: "system:supervisor", actor: { kind: "integration", origin: "system" } });
    L.push("campaign.report.acked", { reportId: "rep-unknown", ackBy: "mystery" });
    L.push("question.answered", { questionId: "q-unknown", by: "mystery" });
    const total = L.length;
    assert.ok(total > 130, `fixture 应 >100 行，实际 ${total}`);
    const expectedHumanSeqs = [...recentSeqs.slice().reverse(), otherSeq, ...oldSeqs.slice().reverse()];
    assert.equal(expectedHumanSeqs.length, 12);
    writeFileSync(ledgerPath, L.text(), "utf8");

    const engine = makeDeskEngine({ ledgerPath, campaigns: [cMain, cOther] });
    // 首次 GET 不阻塞：异步开始扫描，pending 已可用，recent 尚未就绪。
    const first = engine.getDecisionDesk({ scope: "all" });
    assert.equal(first.ready, false);
    assert.deepEqual(first.recentDecisions, []);
    assert.equal(first.recentHasMore, false);
    assert.equal(first.scannedSeq, 0);
    assert.equal(first.totalScanned, 0);
    await waitFor(() => engine.getDecisionDesk({ scope: "all" }).ready === true, { timeoutMs: 3000, label: "recent ready" });
    const desk = engine.getDecisionDesk({ scope: "all" });
    assert.equal(desk.ready, true);
    assert.equal(desk.scannedSeq, total);
    assert.equal(desk.totalScanned, total);
    assert.equal(desk.recentLimit, 30);
    assert.equal(desk.recentDecisions.length, 12, "self/unknown/噪音不得挤入 recentDecisions");
    assert.equal(desk.recentHasMore, false);
    assert.deepEqual(desk.recentDecisions.map((item) => item.seq), expectedHumanSeqs);
    for (let i = 1; i < desk.recentDecisions.length; i += 1) {
      assert.ok(desk.recentDecisions[i - 1].seq > desk.recentDecisions[i].seq, "seq 必须严格降序 new→old");
    }
    for (const item of desk.recentDecisions) assert.equal(item.isHumanDecision, true);
    const bySeq = new Map(desk.recentDecisions.map((item) => [item.seq, item]));
    const allowed = new Set(["seq", "at", "kind", "campaignId", "title", "result", "actorKind", "via", "isHumanDecision", "risk"]);
    const serialized = JSON.stringify(desk.recentDecisions);
    for (const leak of [
      "CANARY_OBJECTIVE", "CANARY_SCOPE", "CANARY_ANSWER", "CANARY_TEXT", "CANARY_APPROVER", "CANARY_MSG", "CANARY_EVIDENCE",
      "CANARY_SESSION", "CANARY_PATH", "CANARY_N", "CANARY_CHALLENGE", "/Users/alice", "secret.md", "session-secret", "evil.example",
      "company-secret", "roadmap.txt", "c20261217100941", "13d032", "agent-cluster-governance", "secret.txt",
    ]) {
      assert.equal(serialized.includes(leak), false, `recentDecisions 泄露 ${leak}`);
    }
    for (const item of desk.recentDecisions) {
      for (const key of Object.keys(item)) assert.ok(allowed.has(key), `非白名单 recent 字段 ${key}`);
      assert.equal(item.title.includes("CANARY"), false);
      if (item.campaignId === "c_main") {
        assert.equal(item.title, "后汇报 季度复盘", "recent title 走同一净化：中文紧邻路径/campaignId/相对路径均剥除");
        assert.equal(item.title.includes("季度复盘"), true);
      }
      else assert.equal(item.title, "另一个任务");
      assert.ok(item.title.length <= 40);
    }
    assert.equal(serialized.includes('"scope"'), false);
    assert.equal(serialized.includes('"answer"'), false);
    assert.equal(serialized.includes('"messageId"'), false);
    assert.equal(serialized.includes('"approver"'), false);
    assert.equal(serialized.includes('"evidence"'), false);
    assert.equal(serialized.includes('"sessionId"'), false);

    // 逐条核对 result / actorKind / via 映射（含旧的 answered 缺省与 legacy approved）。
    const [s135, s134, s133, s132, s131] = recentSeqs.slice().reverse();
    assert.deepEqual([bySeq.get(s131).kind, bySeq.get(s131).result, bySeq.get(s131).actorKind, bySeq.get(s131).via, bySeq.get(s131).risk], ["approval", "approved", "human", "panel", "r3"]);
    assert.deepEqual([bySeq.get(s132).kind, bySeq.get(s132).result, bySeq.get(s132).via], ["question", "revised", "panel"]);
    assert.deepEqual([bySeq.get(s133).kind, bySeq.get(s133).result, bySeq.get(s133).via], ["report", "acked", "conversation"]);
    assert.deepEqual([bySeq.get(s134).kind, bySeq.get(s134).result, bySeq.get(s134).via], ["delivery", "accepted", "conversation"]);
    assert.deepEqual([bySeq.get(s135).kind, bySeq.get(s135).result, bySeq.get(s135).actorKind, bySeq.get(s135).via], ["delivery", "rejected", "human", "panel"]);
    const [oldApproved, oldAnswered, oldPanelAcked, oldPanelAccepted, oldConvAcked, oldRejected] = oldSeqs;
    assert.deepEqual([bySeq.get(oldApproved).result, bySeq.get(oldApproved).via], ["approved", "legacy"]);
    assert.deepEqual([bySeq.get(oldAnswered).result, bySeq.get(oldAnswered).via], ["answered", "panel"]);
    assert.deepEqual([bySeq.get(oldPanelAcked).result, bySeq.get(oldPanelAcked).via], ["acked", "panel"]);
    assert.deepEqual([bySeq.get(oldPanelAccepted).result, bySeq.get(oldPanelAccepted).via], ["accepted", "panel"]);
    assert.deepEqual([bySeq.get(oldConvAcked).result, bySeq.get(oldConvAcked).via], ["acked", "conversation"]);
    assert.deepEqual([bySeq.get(oldRejected).result, bySeq.get(oldRejected).via], ["rejected", "conversation"]);
    assert.equal(bySeq.has(otherSeq), true);
    assert.equal(bySeq.get(otherSeq).title, "另一个任务");
    assert.equal(desk.recentDecisions.some((item) => item.result === "self-decided"), false);

    // scope 过滤：显式 campaignIds 与引擎本地 recent/history 口径。
    const onlyMain = engine.getDecisionDesk({ scope: "recent", campaignIds: ["c_main"], supervisor: null });
    assert.equal(onlyMain.scope, "recent");
    assert.equal(onlyMain.recentDecisions.some((item) => item.seq === otherSeq), false);
    assert.equal(onlyMain.recentDecisions.length, 11);
    assert.equal(onlyMain.recentHasMore, false);
    const onlyOther = engine.getDecisionDesk({ scope: "all", campaignIds: ["c_other"], supervisor: null });
    assert.deepEqual(onlyOther.recentDecisions.map((item) => item.seq), [otherSeq]);
    assert.equal(onlyOther.recentHasMore, false);
    // 本地 scope（未传 campaignIds）：c_main=running→recent；c_other=completed→history。
    const localRecent = engine.getDecisionDesk({ scope: "recent" });
    assert.equal(localRecent.recentDecisions.length, 11);
    assert.equal(localRecent.recentDecisions.some((item) => item.seq === otherSeq), false);
    const localHistory = engine.getDecisionDesk({ scope: "history" });
    assert.deepEqual(localHistory.recentDecisions.map((item) => item.seq), [otherSeq]);
    assert.equal(localHistory.recentHasMore, false);
    const localAll = engine.getDecisionDesk({ scope: "all" });
    assert.equal(localAll.recentHasMore, false);
    assert.equal(localAll.recentDecisions.length, 12);
  } finally {
    tmp.cleanup();
  }
});

test("recentDecisions：limit 30、recentHasMore 只在同口径更早还有人类记录时为真（scope 感知）", async () => {
  const tmp = tempDir();
  try {
    const ledgerPath = join(tmp.dir, "ledger.jsonl");
    const cA = campaign({ id: "c_a", status: "awaiting-human", objective: "A 待决策", updatedAt: NOW });
    const cB = campaign({ id: "c_b", status: "blocked", objective: "B 历史停批", updatedAt: "2025-01-01T00:00:00.000Z" });
    const cC = campaign({ id: "c_c", status: "completed", objective: "C 已完成", updatedAt: NOW });
    const L = ledgerLines();
    const actor = { kind: "human", origin: "panel", principalId: "owner:local" };
    const seqA = [];
    for (let i = 0; i < 20; i += 1) {
      if (i % 2 === 0) seqA.push(L.push("approval.granted", { risk: "r2", approver: "owner:local", actor }, { campaignId: "c_a" }));
      else seqA.push(L.push("question.answered", { by: "owner:local", effect: i % 3 === 0 ? "approve" : "revise" }, { campaignId: "c_a" }));
    }
    const seqB = [];
    for (let i = 0; i < 17; i += 1) seqB.push(L.push("campaign.report.acked", { reportId: `rep-b${i}`, ackBy: "owner:local" }, { campaignId: "c_b" }));
    const seqC = [];
    for (let i = 0; i < 5; i += 1) seqC.push(L.push("campaign.accepted", { by: "owner:local", messageId: null }, { campaignId: "c_c" }));
    L.push("approval.self-decided", { approver: "self:supervisor", risk: "r2" }, { campaignId: "c_a" });
    writeFileSync(ledgerPath, L.text(), "utf8");

    const cAWithPending = { ...cA, approvals: [{ requestId: "req-a", state: "pending", risk: "r2" }] };
    const cBWithPending = {
      ...cB,
      approvals: [{ requestId: "req-b", state: "pending", risk: "r3" }],
      reports: [{ id: "rep-b-open", kind: "p0", requiresAck: true, ackState: "gate-blocked" }],
    };
    const engine = makeDeskEngine({ ledgerPath, campaigns: [cAWithPending, cBWithPending, cC] });

    const all = await warmed(engine, { scope: "all" });
    assert.equal(all.recentDecisions.length, 30);
    assert.equal(all.recentHasMore, true);
    assert.deepEqual(all.recentDecisions.map((item) => item.seq), [...seqC.slice().reverse(), ...seqB.slice().reverse(), ...seqA.slice().reverse()].slice(0, 30));
    for (const item of all.recentDecisions) assert.equal(item.isHumanDecision, true);
    // 四桶合计：cA 1 decide；cB sign 1 + ack 1；cC 终态不计。
    assert.deepEqual(all.counts, { sign: 1, ack: 1, decide: 1, accept: 0, actionable: 3 });

    // scope=recent：cA(20 条人类) + cC 终态→history；cB 旧 blocked→history。
    // 可见 recent 只有 cA：20 条 <30 → 全返回且 hasMore=false（不能把不可见的 cB 算进分母）。
    const recent = engine.getDecisionDesk({ scope: "recent" });
    assert.equal(recent.recentDecisions.length, 20);
    assert.equal(recent.recentHasMore, false);
    assert.deepEqual(recent.recentDecisions.map((item) => item.seq), seqA.slice().reverse());
    assert.deepEqual(recent.pending.decide.map((item) => item.itemId), ["req-a"]);
    assert.deepEqual([recent.pending.sign.length, recent.pending.ack.length, recent.pending.accept.length], [0, 0, 0]);

    // scope=history：cB(17) + cC(5) = 22 条人类；pending 只剩 cB 的 sign+ack。
    const history = engine.getDecisionDesk({ scope: "history" });
    assert.equal(history.recentDecisions.length, 22);
    assert.equal(history.recentHasMore, false);
    assert.deepEqual(history.recentDecisions.map((item) => item.seq), [...seqC.slice().reverse(), ...seqB.slice().reverse()]);
    assert.deepEqual(history.pending.sign.map((item) => item.itemId), ["req-b"]);
    assert.deepEqual(history.pending.ack.map((item) => item.itemId), ["rep-b-open"]);
    assert.deepEqual([history.pending.decide.length, history.pending.accept.length], [0, 0]);

    // 未知 scope 回退 all。
    assert.equal(engine.getDecisionDesk({ scope: "bogus" }).scope, "all");
    // 显式 campaignIds 过滤（模拟 server 传入过滤后的列表）。
    const onlyC = engine.getDecisionDesk({ scope: "all", campaignIds: ["c_c"] });
    assert.deepEqual(onlyC.recentDecisions.map((item) => item.seq), seqC.slice().reverse());
    assert.equal(onlyC.recentHasMore, false);
    assert.equal(onlyC.counts.actionable, 0);
  } finally {
    tmp.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. 生命周期：异步装载、增量 append、截断/损坏/seq 回退重建、只读、性能
// ---------------------------------------------------------------------------

test("生命周期：ready:false→true；增量 append 不重复；无换行尾行；截断/损坏/seq 回退重建；不写文件", async () => {
  const tmp = tempDir();
  try {
    const ledgerPath = join(tmp.dir, "ledger.jsonl");
    const cMain = campaign({ id: "c_main", status: "awaiting-human", objective: "生命周期验证" });
    const L = ledgerLines();
    const actor = { kind: "human", origin: "panel", principalId: "owner:local" };
    L.push("approval.granted", { risk: "r2", approver: "owner:local", actor });
    L.push("question.answered", { by: "owner:local", effect: "approve" });
    L.push("approval.self-decided", { approver: "self:supervisor", risk: "r2" });
    writeFileSync(ledgerPath, L.text(), "utf8");
    const engine = makeDeskEngine({ ledgerPath, campaigns: [cMain] });

    // 首次 GET 同步返回 ready:false（装载异步进行），不阻塞；pending 仍可用。
    const t0 = performance.now();
    const first = engine.getDecisionDesk({ scope: "all" });
    assert.ok(performance.now() - t0 < 100);
    assert.equal(first.ready, false);
    assert.deepEqual(first.recentDecisions, []);
    assert.deepEqual(first.pending, { sign: [], ack: [], decide: [], accept: [] });
    await waitFor(() => engine.getDecisionDesk({ scope: "all" }).ready === true, { timeoutMs: 2000, label: "ready" });
    let desk = engine.getDecisionDesk({ scope: "all" });
    assert.equal(desk.ready, true);
    assert.deepEqual([desk.scannedSeq, desk.totalScanned, desk.recentDecisions.length], [3, 3, 2]);
    assert.deepEqual(desk.recentDecisions.map((item) => item.seq), [2, 1]);

    // 记录只读基线：目录项 + 账本 mtime/content；之后的 GET 不得改任何文件。
    const beforeNames = readdirSync(tmp.dir).sort();
    const beforeStat = statSync(ledgerPath);
    const beforeContent = readFileSync(ledgerPath, "utf8");

    // 增量 append：新人类记录立即可见（同步 tail），newest 在首，不重复。
    const seq4 = L.push("campaign.report.acked", { reportId: "rep-4", ackBy: "owner:local" });
    appendFileSync(ledgerPath, `${L.text().split("\n").filter(Boolean).slice(-1)[0]}\n`, "utf8");
    desk = engine.getDecisionDesk({ scope: "all" });
    assert.equal(desk.ready, true);
    assert.deepEqual([desk.scannedSeq, desk.totalScanned, desk.recentDecisions.length], [seq4, 4, 3]);
    assert.deepEqual(desk.recentDecisions.map((item) => item.seq), [4, 2, 1]);
    assert.equal(desk.recentDecisions[0].result, "acked");
    // 再 append 噪音 + 一条新人类记录（一次性两行），counts 正确且无重复。
    L.push("node.completed", { nodeId: "u1" });
    const seq6 = L.push("campaign.accepted", { by: "owner:local", messageId: null });
    appendFileSync(ledgerPath, L.text().split("\n").filter(Boolean).slice(-2).join("\n") + "\n", "utf8");
    desk = engine.getDecisionDesk({ scope: "all" });
    assert.deepEqual([desk.scannedSeq, desk.totalScanned, desk.recentDecisions.length], [seq6, 6, 4]);
    assert.deepEqual(desk.recentDecisions.map((item) => item.seq), [6, 4, 2, 1]);

    // 末尾不带换行的完整 JSON 行：立即吸收；下一次 newline 到来不重复计数。
    const L2seq7 = L.push("question.answered", { by: "owner:local", effect: "revise" });
    const line7 = L.text().split("\n").filter(Boolean).slice(-1)[0];
    appendFileSync(ledgerPath, line7, "utf8");
    desk = engine.getDecisionDesk({ scope: "all" });
    assert.equal(desk.ready, true);
    assert.deepEqual([desk.scannedSeq, desk.totalScanned, desk.recentDecisions.length], [L2seq7, 7, 5]);
    assert.deepEqual(desk.recentDecisions.map((item) => item.seq), [7, 6, 4, 2, 1]);
    appendFileSync(ledgerPath, "\n", "utf8");
    desk = engine.getDecisionDesk({ scope: "all" });
    assert.deepEqual([desk.scannedSeq, desk.totalScanned, desk.recentDecisions.length], [7, 7, 5]);

    // 写到一半的半行（非法 JSON）→ 保持未就绪，不把半行当损坏清空；补齐后恢复。
    const line8 = JSON.stringify({ seq: 8, at: NOW, kind: "approval.granted", campaignId: "c_main", payload: { risk: "r2", approver: "owner:local", actor } });
    appendFileSync(ledgerPath, line8.slice(0, 20), "utf8");
    desk = engine.getDecisionDesk({ scope: "all" });
    assert.equal(desk.ready, false);
    assert.deepEqual(desk.recentDecisions, []);
    appendFileSync(ledgerPath, `${line8.slice(20)}\n`, "utf8");
    desk = engine.getDecisionDesk({ scope: "all" });
    assert.equal(desk.ready, true);
    assert.deepEqual([desk.scannedSeq, desk.totalScanned, desk.recentDecisions.length], [8, 8, 6]);
    assert.deepEqual(desk.recentDecisions.map((item) => item.seq), [8, 7, 6, 4, 2, 1]);

    // 截断（size 回退）→ 清缓存并异步重建：本次 ready:false、recent 空；随后只含剩余记录。
    const kept = readFileSync(ledgerPath, "utf8").split("\n").slice(0, 2).join("\n") + "\n";
    writeFileSync(ledgerPath, kept, "utf8");
    const truncated = engine.getDecisionDesk({ scope: "all" });
    assert.equal(truncated.ready, false);
    assert.deepEqual(truncated.recentDecisions, []);
    assert.equal(truncated.scannedSeq, 0);
    await waitFor(() => engine.getDecisionDesk({ scope: "all" }).ready === true, { timeoutMs: 2000, label: "rebuilt after truncate" });
    desk = engine.getDecisionDesk({ scope: "all" });
    assert.deepEqual([desk.scannedSeq, desk.totalScanned, desk.recentDecisions.length], [2, 2, 2]);
    assert.deepEqual(desk.recentDecisions.map((item) => item.seq), [2, 1]);

    // 损坏（在尾部追加坏 JSON 行）→ 清空重建失败 → ready:false 空投影，不抛错。
    appendFileSync(ledgerPath, "{not valid json\n", "utf8");
    const corruptSeen = engine.getDecisionDesk({ scope: "all" });
    assert.equal(corruptSeen.ready, false);
    assert.deepEqual(corruptSeen.recentDecisions, []);
    await waitFor(() => engine._decisionDeskCacheState.failure !== null && engine._decisionDeskCacheState.scanning === false, { timeoutMs: 2000, label: "corrupt detected" });
    desk = engine.getDecisionDesk({ scope: "all" });
    assert.equal(desk.ready, false);
    assert.deepEqual(desk.recentDecisions, []);
    assert.equal(desk.error === undefined, true);
    assert.equal(engine._decisionDeskCacheState.error, "ledger_corrupt");
    assert.equal(engine._decisionDeskCacheState.humanByCampaign.size, 0, "损坏后缓存已清空");

    // 修复文件（重写为合法 seq 1..2 的新内容）→ 下一次 GET 发现文件变化，重建成功。
    const repaired = ledgerLines();
    repaired.push("approval.granted", { risk: "r2", approver: "owner:local", actor });
    repaired.push("question.answered", { by: "owner:local", effect: "abandon" });
    writeFileSync(ledgerPath, repaired.text(), "utf8");
    await waitFor(() => engine.getDecisionDesk({ scope: "all" }).ready === true, { timeoutMs: 2000, label: "recovered after repair" });
    desk = engine.getDecisionDesk({ scope: "all" });
    assert.deepEqual(desk.recentDecisions.map((item) => item.result), ["abandoned", "approved"]);
    assert.deepEqual(desk.recentDecisions.map((item) => item.seq), [2, 1]);

    // seq 回退/跳号：追加 seq 不连续的条目（应为 3，写 9）→ 清缓存重建失败 → ready:false。
    appendFileSync(ledgerPath, `${JSON.stringify({ seq: 9, at: NOW, kind: "approval.granted", campaignId: "c_main", payload: { approver: "owner:local", actor } })}\n`, "utf8");
    assert.equal(engine.getDecisionDesk({ scope: "all" }).ready, false);
    await waitFor(() => engine._decisionDeskCacheState.failure !== null && engine._decisionDeskCacheState.scanning === false, { timeoutMs: 2000, label: "seq gap detected" });
    assert.equal(engine.getDecisionDesk({ scope: "all" }).ready, false);
    assert.equal(engine._decisionDeskCacheState.error, "ledger_corrupt");

    // 只读校验：整个生命周期引擎从不写目录或账本（账本始终是测试自己写入的文件）。
    // 修复为原始三行内容后校验目录没有多出文件且引擎不碰 mtime。
    const finalLines = ledgerLines();
    finalLines.push("approval.granted", { risk: "r2", approver: "owner:local", actor });
    finalLines.push("question.answered", { by: "owner:local", effect: "approve" });
    finalLines.push("approval.self-decided", { approver: "self:supervisor", risk: "r2" });
    writeFileSync(ledgerPath, finalLines.text(), "utf8");
    await waitFor(() => engine.getDecisionDesk({ scope: "all" }).ready === true, { timeoutMs: 2000, label: "final ready" });
    const finalStat = statSync(ledgerPath);
    const finalContent = readFileSync(ledgerPath, "utf8");
    for (let i = 0; i < 5; i += 1) engine.getDecisionDesk({ scope: "all" });
    assert.equal(statSync(ledgerPath).mtimeMs, finalStat.mtimeMs);
    assert.equal(readFileSync(ledgerPath, "utf8"), finalContent);
    assert.deepEqual(readdirSync(tmp.dir).sort(), ["ledger.jsonl"], "引擎不得在目录里创建任何运行期文件");
    assert.equal(beforeNames.length >= 1, true);
    assert.equal(beforeContent.startsWith('{"seq":1'), true);
    assert.ok(beforeStat.size > 0);
  } finally {
    tmp.cleanup();
  }
});

test("性能冒烟：5k 行首次 GET ready:false 且 <100ms，后台扫描 <2s 完成，结果完整", async () => {
  const tmp = tempDir();
  try {
    const ledgerPath = join(tmp.dir, "ledger.jsonl");
    const cMain = campaign({ id: "c_main", status: "running", objective: "性能冒烟任务" });
    const L = ledgerLines();
    const actor = { kind: "human", origin: "panel", principalId: "owner:local" };
    let humanCount = 0;
    for (let i = 0; i < 5000; i += 1) {
      if (i % 125 === 0) {
        L.push("approval.granted", { risk: "r2", approver: "owner:local", actor, scope: { big: "x".repeat(120) } });
        humanCount += 1;
      } else if (i % 125 === 1) {
        L.push("question.answered", { by: "owner:local", effect: "approve", answer: "y".repeat(120) });
        humanCount += 1;
      } else if (i % 125 === 2) {
        L.push("approval.self-decided", { approver: "self:supervisor", risk: "r2" });
      } else {
        L.push("node.completed", { nodeId: `u${i}`, text: "z".repeat(160) });
      }
    }
    assert.equal(L.length, 5000);
    writeFileSync(ledgerPath, L.text(), "utf8");
    const size = statSync(ledgerPath).size;
    assert.ok(size > 500_000, `fixture 字节数 ${size} 应足够大`);
    const engine = makeDeskEngine({ ledgerPath, campaigns: [cMain] });

    const started = performance.now();
    const first = engine.getDecisionDesk({ scope: "all" });
    const firstMs = performance.now() - started;
    assert.equal(first.ready, false);
    assert.ok(firstMs < 100, `首次 GET ${firstMs.toFixed(1)}ms 应 <100ms`);
    await waitFor(() => engine.getDecisionDesk({ scope: "all" }).ready === true, { timeoutMs: 2000, label: "5k scan" });
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 2000, `5k 行后台扫描 ${elapsed.toFixed(0)}ms 应 <2000ms`);
    const desk = engine.getDecisionDesk({ scope: "all" });
    assert.equal(desk.ready, true);
    assert.equal(desk.scannedSeq, 5000);
    assert.equal(desk.totalScanned, 5000);
    assert.equal(desk.recentDecisions.length, 30);
    assert.equal(desk.recentHasMore, true);
    for (const item of desk.recentDecisions) assert.equal(item.isHumanDecision, true);
    assert.ok(desk.recentDecisions[0].seq > desk.recentDecisions[29].seq);
    // 已就绪后的稳态 GET：只 stat，远低于 50ms。
    const steadyStart = performance.now();
    const steady = engine.getDecisionDesk({ scope: "all" });
    const steadyMs = performance.now() - steadyStart;
    assert.equal(steady.ready, true);
    assert.ok(steadyMs < 50, `稳态 GET ${steadyMs.toFixed(1)}ms 应 <50ms`);
  } finally {
    tmp.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 6. server 集成：GET /api/state 含 decisionDesk，其它字段不变，损坏时仍 200
// ---------------------------------------------------------------------------

function req({ token, url }) {
  return {
    method: "GET",
    url,
    headers: { host: "127.0.0.1:58103", "x-agent-cluster-token": token },
    socket: { remoteAddress: "127.0.0.1" },
    on: () => {},
  };
}

function makeRes() {
  const res = {
    statusCode: null,
    headers: null,
    body: "",
    writeHead(code, headers) { res.statusCode = code; res.headers = headers; },
    end(body) { res.body = body || ""; },
  };
  return res;
}

function serverEngineFor(deskEngine, campaigns) {
  return {
    list: () => campaigns.map((item) => ({
      id: item.id, objective: item.objective, status: item.status, stage: item.stage || "S2",
      pendingApprovals: 0, openQuestions: 0, deferred: [], tokens: { input: 0, output: 0 },
    })),
    ledger: () => [],
    verifyLedger: () => ({ ok: true }),
    manuals: { list: () => [] },
    catalog: [],
    runner: null,
    capacitySnapshot: () => null,
    duty: { list: () => [] },
    getDecisionDesk: (options) => deskEngine.getDecisionDesk(options),
  };
}

test("server 集成：GET /api/state 带 decisionDesk（scope 透传、现有字段不变），账本损坏仍 200", async () => {
  const tmp = tempDir();
  try {
    const ledgerPath = join(tmp.dir, "ledger.jsonl");
    const cA = campaign({
      id: "c_a", objective: "A 待决策任务", status: "awaiting-human", updatedAt: NOW,
      approvals: [{ requestId: "req-a", state: "pending", risk: "r3", expiresAt: NOW_MS + 60_000 }],
      reports: [{ id: "rep-a", kind: "p0", requiresAck: true, ackState: "unacked" }],
    });
    const cB = campaign({ id: "c_b", objective: "B 历史任务", status: "blocked", updatedAt: "2025-01-01T00:00:00.000Z" });
    const L = ledgerLines();
    const actor = { kind: "human", origin: "panel", principalId: "owner:local" };
    L.push("approval.granted", { risk: "r3", approver: "owner:local", actor }, { campaignId: "c_a" });
    L.push("campaign.report.acked", { reportId: "rep-old", ackBy: "human:message:m-1", via: "conversation" }, { campaignId: "c_a" });
    L.push("campaign.accepted", { by: "owner:local", messageId: null }, { campaignId: "c_b" });
    writeFileSync(ledgerPath, L.text(), "utf8");
    const deskEngine = makeDeskEngine({ ledgerPath, campaigns: [cA, cB], now: NOW });
    const server = new PanelServer({
      ctx: fakeCtx(), engine: serverEngineFor(deskEngine, [cA, cB]), config: { token: "desk-test-token", stateDir: tmp.dir }, logger: () => {},
    });
    await waitFor(() => deskEngine.getDecisionDesk({ scope: "all" }).ready === true, { timeoutMs: 2000, label: "server desk ready" });

    const res = makeRes();
    await server.handle(req({ token: "desk-test-token", url: "/plugins/agent-cluster/api/state?scope=recent&token=desk-test-token" }), res);
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.ok, true);
    assert.equal(body.scope, "recent");
    assert.deepEqual(body.campaigns.map((item) => item.id), ["c_a"]);
    // 现有字段保持原样/原 shape。
    for (const key of [
      "ok", "version", "route", "scope", "supervisor", "campaigns", "count", "total", "scopeCounts", "supervisors",
      "archivedSupervisors", "supervisorArchiveCorrupt", "hiddenWorkspaces", "uiHiddenCorrupt", "ledger", "ledgerTotal",
      "ledgerLimit", "verified", "counts", "usage", "settings", "models", "manuals", "queue", "attention", "economy",
      "seat", "defaultModel", "workspaces", "runner", "projectOwners", "duty", "capacity", "decisionDesk",
    ]) assert.ok(key in body, `state 缺少字段 ${key}`);
    assert.equal(body.count, 1);
    assert.equal(body.total, 2);
    assert.equal(body.ledgerTotal, 0);
    assert.equal(body.verified, true);
    const desk = body.decisionDesk;
    assert.equal(desk.version, 1);
    assert.equal(desk.ready, true);
    assert.equal(desk.scope, "recent");
    assert.equal(desk.recentLimit, 30);
    // scope=recent → 只有 c_a 可见：sign 1（r3 审批）+ ack 1；history-only c_b 不出现；recent 只含 c_a 两条人类记录。
    assert.deepEqual(desk.counts, { sign: 1, ack: 1, decide: 0, accept: 0, actionable: 2 });
    assert.deepEqual(desk.recentDecisions.map((item) => item.campaignId), ["c_a", "c_a"]);
    assert.deepEqual(desk.recentDecisions.map((item) => item.result), ["acked", "approved"]);
    assert.equal(desk.recentHasMore, false);
    // pending 不可见 campaign 的条目不得出现。
    assert.equal(JSON.stringify(desk.pending).includes("c_b"), false);

    // 账本变坏：/api/state 仍 200，其它字段与之前一致，decisionDesk 退化为 ready:false 空投影。
    appendFileSync(ledgerPath, "{broken\n", "utf8");
    await waitFor(() => deskEngine.getDecisionDesk({ scope: "recent", campaignIds: ["c_a"] }).ready === false
      && deskEngine._decisionDeskCacheState.failure !== null && deskEngine._decisionDeskCacheState.scanning === false, { timeoutMs: 2000, label: "corrupt observed via server" });
    const res2 = makeRes();
    await server.handle(req({ token: "desk-test-token", url: "/plugins/agent-cluster/api/state?scope=recent&token=desk-test-token" }), res2);
    assert.equal(res2.statusCode, 200);
    const body2 = JSON.parse(res2.body);
    assert.equal(body2.ok, true);
    for (const key of ["campaigns", "count", "total", "scope", "attention", "seat", "economy", "queue", "ledgerTotal", "verified", "counts", "usage"]) {
      assert.deepEqual(body2[key], body[key], `损坏账本不应改变 ${key}`);
    }
    assert.equal(body2.decisionDesk.ready, false);
    assert.deepEqual(body2.decisionDesk.recentDecisions, []);
    assert.equal(body2.decisionDesk.scannedSeq, 0);
    assert.equal(body2.decisionDesk.totalScanned, 0);
    // 待办来自内存事实，不依赖账本可读性：仍保留 sign/ack。
    assert.deepEqual(body2.decisionDesk.counts, { sign: 1, ack: 1, decide: 0, accept: 0, actionable: 2 });

    // 没有 getDecisionDesk 的旧引擎桩：decisionDesk 为 null，其余字段照旧（零回归）。
    const legacyServer = new PanelServer({
      ctx: fakeCtx(), engine: { ...serverEngineFor(deskEngine, [cA, cB]), getDecisionDesk: undefined }, config: { token: "desk-test-token", stateDir: tmp.dir }, logger: () => {},
    });
    const legacyState = await legacyServer.state(new URLSearchParams({ scope: "all" }));
    assert.equal(legacyState.decisionDesk, null);
    assert.equal(legacyState.ok, true);
    assert.equal(legacyState.count, 2);
    // 引擎 getDecisionDesk 抛错也只会让该字段为 null。
    const throwingServer = new PanelServer({
      ctx: fakeCtx(), engine: { ...serverEngineFor(deskEngine, [cA, cB]), getDecisionDesk: () => { throw new Error("boom"); } }, config: { token: "desk-test-token", stateDir: tmp.dir }, logger: () => {},
    });
    const throwingState = await throwingServer.state(new URLSearchParams({ scope: "all" }));
    assert.equal(throwingState.decisionDesk, null);
    assert.equal(throwingState.ok, true);

    // 引擎内部 never-throw：时钟坏掉时退化为 ready:false 的空投影而不是抛错。
    const brokenClockEngine = makeDeskEngine({ ledgerPath: join(tmp.dir, "none.jsonl"), campaigns: [cA] });
    brokenClockEngine.now = () => { throw new Error("clock down"); };
    const degraded = brokenClockEngine.getDecisionDesk({ scope: "recent" });
    assert.equal(degraded.version, 1);
    assert.equal(degraded.ready, false);
    assert.equal(degraded.scope, "recent");
    assert.deepEqual(degraded.counts, { sign: 0, ack: 0, decide: 0, accept: 0, actionable: 0 });
    assert.deepEqual(degraded.recentDecisions, []);
    assert.equal(degraded.recentHasMore, false);
    assert.equal(degraded.recentLimit, 30);
    assert.equal(typeof degraded.generatedAt, "string");
  } finally {
    tmp.cleanup();
  }
});
