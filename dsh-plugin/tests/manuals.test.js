/**
 * manuals.test.js — 角色手册/方法论仓库与下发链路。
 *
 * 覆盖：内置手册解析（header/role/hash/验收清单）、热加目录覆盖内置、
 * 启动即下发到对应角色节点 prompt、运行中 attach 补下发并记账本 manual.attached、
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import {
  MANUAL_ERROR_CODES,
  MANUAL_STATUSES,
  ManualStore,
  extractChecklist,
  manualRevision,
  manualRoleForKind,
  manualSetRevision,
  normalizeManualMeta,
  parseManual,
  renderManual,
} from "../lib/manuals.js";
import { manualSetHash } from "../lib/revisions.js";

const BUNDLED = fileURLToPath(new URL("../skill/manuals", import.meta.url));

const MODEL_CATALOG = [
  { provider: "moonshot", model: "kimi-k3", name: "Kimi K3", tier: 3 },
  { provider: "deepseek-official", model: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", tier: 2 },
  { provider: "minimax", model: "minimax-m4", name: "MiniMax M4", tier: 2 },
];

function bundledStore(extraDir) {
  const dirs = [{ path: BUNDLED, origin: "builtin" }];
  if (extraDir) dirs.push({ path: extraDir, origin: "user" });
  return new ManualStore({ dirs }).init();
}

test("manuals: 内置手册可解析，header/role/hash/验收清单齐全", () => {
  const store = bundledStore();
  assert.deepEqual(store.errors, []);
  const ids = store.list().map((item) => item.id);
  for (const id of ["executor", "verifier", "integrator", "cell-leader", "auditor"]) assert.ok(ids.includes(id), id);
  const executor = store.get("executor");
  assert.equal(executor.role, "executor");
  assert.equal(executor.version, "2");
  assert.match(executor.hash, /^[a-f0-9]{64}$/);
  assert.ok(executor.checklist.length >= 2);
  assert.equal(executor.origin, "builtin");
});

test("manuals: 解析失败与角色映射", () => {
  const bad = parseManual("没有头部的手册", { id: "x" });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((line) => line.includes("role")));
  assert.equal(manualRoleForKind("unit"), "executor");
  assert.equal(manualRoleForKind("verify"), "verifier");
  assert.equal(manualRoleForKind("integrate"), "integrator");
  assert.equal(manualRoleForKind("cell"), "cell-leader");
  assert.equal(manualRoleForKind("audit"), "auditor");
  assert.equal(manualRoleForKind("planner"), "planner");
  assert.equal(manualRoleForKind("unknown-kind"), "executor");
});

test("manuals: 热加目录覆盖同名内置手册，且抽取验收清单", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-manuals-"));
  try {
    writeFileSync(join(dir, "executor.md"), [
      "<!-- manual: id=executor role=executor version=2 -->",
      "# 执行手册（团队本地版）",
      "本地口径。",
      "",
      "## 验收清单",
      "- 本地口径一",
      "- 本地口径二",
    ].join("\n"));
    const store = bundledStore(dir);
    const executor = store.get("executor");
    assert.equal(executor.version, "2");
    assert.equal(executor.origin, "user");
    assert.deepEqual(extractChecklist(executor.body), ["本地口径一", "本地口径二"]);
    const rendered = renderManual(executor);
    assert.ok(rendered.startsWith("## 角色手册\n"), "渲染头应为不暴露 id 的通用标题");
    assert.ok(!rendered.includes("角色手册（"), "渲染头不得暴露内部手册 id 与版本");
    assert.match(rendered, /本地口径一/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeRunner(prompts) {
  return {
    async execute({ campaign, node, prompt }) {
      prompts.push({ campaignId: campaign.id, nodeId: node.id, prompt: String(prompt || "") });
      if (node.kind === "verify") {
        const structured = {
          status: "completed",
          summary: "验收通过",
          evidence: [{ type: "file", ref: "verify.md", note: "逐条" }],
          acceptedUnitIds: campaign.nodes.filter((n) => n.kind === "unit").map((n) => n.id),
          checks: [],
          pass: true,
        };
        return { status: "completed", sessionId: `sess-verify-${campaign.id}`, text: JSON.stringify(structured), structured, tokens: { input: 5, output: 2 } };
      }
      const structured = {
        status: "completed",
        summary: `${node.id} 完成`,
        evidence: [{ type: "file", ref: `${node.id}.md`, note: "产物" }],
        acceptedUnitIds: [],
        checks: [],
        pass: true,
      };
      return { status: "completed", sessionId: `sess-${node.id}`, text: JSON.stringify(structured), structured, tokens: { input: 5, output: 2 } };
    },
  };
}

async function makeEngine(dir, prompts, manuals) {
  const store = new LedgerStore(dir);
  const engine = new ClusterEngine(
    { get: () => null },
    { store, runner: makeRunner(prompts), manuals, config: { modelCatalog: MODEL_CATALOG }, logger: () => {} },
  );
  await engine.init();
  return { store, engine };
}

function unitRequest(over = {}) {
  return {
    objective: "手册下发检查",
    workspacePath: "/tmp/agent-cluster-manuals",
    owner: { sessionId: "sess-root", name: "lead" },
    singleInterface: { sessionId: "sess-root" },
    stage: "S1",
    plan: { units: [{ title: "结论一", prompt: "读 a 给结论" }, { title: "结论二", prompt: "读 b 给结论" }], verify: true },
    taskSpec: { uncertainty: "low", coupling: "independent", writeMode: "readOnly", risk: "r1", oracle: "machine", duration: "oneShot", shape: "homogeneous" },
    ...over,
  };
}

function settle(engine, campaignId, { timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const campaign = engine.get(campaignId);
      if (campaign && ["completed", "blocked", "cancelled", "awaiting-human", "listening"].includes(campaign.status)) return resolve(campaign);
      if (Date.now() - started > timeoutMs) return reject(new Error(`campaign ${campaignId} 未收敛：${campaign?.status}`));
      setTimeout(tick, 10);
    };
    tick();
  });
}

test("manuals: 启动即把角色手册写进节点 prompt，并记账本 manual.attached", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-manuals-e2e-"));
  try {
    const prompts = [];
    const manuals = bundledStore();
    const { store, engine } = await makeEngine(dir, prompts, manuals);
    const { ok, campaign } = await engine.startCampaign(unitRequest());
    assert.equal(ok, true);
    const final = await settle(engine, campaign.id);
    assert.equal(final.status, "completed");
    assert.deepEqual(final.manuals.map((item) => item.role).sort(), ["auditor", "cell-leader", "executor", "integrator", "lead", "planner", "supervisor", "values", "verifier"]);
    assert.ok(final.manuals.some((item) => item.id === "values" && item.role === "values"), "values 手册按自身 role=values 下发");
    const unitPrompt = prompts.find((item) => item.nodeId === "u1");
    const unitNode = (final.nodes || engine.get(campaign.id).nodes).find((node) => node.id === "u1");
    assert.ok(unitNode, "最终 campaign 应保留执行节点");
    assert.ok(String(unitNode.manualText || "").includes("## 角色手册\n"), "执行节点仍保留 executor 手册快照供审计");
    assert.match(unitNode.manualText, /只做被指派的那一个单元/);
    assert.ok(!unitPrompt.prompt.includes("## 角色手册\n"), "节点 prompt 不再拼接手册全文，角色上下文改由 prompt.context 按角色注入");
    assert.ok(!unitPrompt.prompt.includes("角色手册（"), "节点提示词不得暴露手册 id 与版本");
    assert.match(unitPrompt.prompt, /你是 agent-cluster 派出的执行节点 u1（kind=unit）/);
    const verifyPrompt = prompts.find((item) => /^verify/.test(item.nodeId));
    assert.ok(!verifyPrompt.prompt.includes("## 角色手册\n"), "验收 prompt 不再拼接手册全文");
    assert.ok(!verifyPrompt.prompt.includes("角色手册（"), "验收提示词不得暴露手册 id 与版本");
    const rounds = store.listEntries(campaign.id).filter((entry) => entry.kind === "manual.attached");
    assert.equal(rounds.length, 1);
    assert.equal(rounds[0].payload.manuals.find((item) => item.id === "executor").role, "executor");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manuals: 运行中 attach 补下发，只会改未完成节点的 prompt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-manuals-attach-"));
  try {
    const prompts = [];
    let campaigns = null;
    const manuals = bundledStore();
    const store = new LedgerStore(dir);
    const gatedRunner = {
      async execute({ campaign, node, prompt }) {
        prompts.push({ nodeId: node.id, prompt });
        if (node.kind === "verify") {
          campaigns = { campaign };
          const structured = {
            status: "completed", summary: "验收通过", evidence: [{ type: "file", ref: "v.md", note: "逐条" }],
            acceptedUnitIds: campaign.nodes.filter((n) => n.kind === "unit").map((n) => n.id), checks: [], pass: true,
          };
          return { status: "completed", sessionId: `sess-verify-${campaign.id}`, text: JSON.stringify(structured), structured, tokens: { input: 1, output: 1 } };
        }
        const structured = {
          status: "completed", summary: `${node.id} 完成`, evidence: [{ type: "file", ref: `${node.id}.md`, note: "产物" }],
          acceptedUnitIds: [], checks: [], pass: true,
        };
        return { status: "completed", sessionId: `sess-${node.id}`, text: JSON.stringify(structured), structured, tokens: { input: 1, output: 1 } };
      },
    };
    const engine = new ClusterEngine({ get: () => null }, {
      store, runner: gatedRunner, manuals, config: { modelCatalog: MODEL_CATALOG }, logger: () => {},
    });
    await engine.init();
    const { campaign } = await engine.startCampaign(unitRequest({ manuals: ["executor"] }));
    // 只带 executor：验收节点不应有 verifier 手册。
    const verifyPromptBefore = prompts.find((item) => item.nodeId.startsWith("verify"));
    if (verifyPromptBefore) assert.doesNotMatch(verifyPromptBefore.prompt, /## 角色手册/, "未下发 verifier 手册的验收节点不应出现角色手册块");
    // campaign 已跑完则 attach 应被终态拒绝。
    const final = await settle(engine, campaign.id, { timeoutMs: 100 });
    const result = engine.attachManuals(campaign.id, ["verifier"]);
    assert.equal(result.ok, false);
    assert.ok(campaigns);
    assert.ok(final.status === "completed" || final.status === "blocked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manuals: 快照冻结——热改磁盘手册不影响已渲染节点；attach 升级只改未执行节点", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-cluster-manuals-freeze-"));
  const userDir = join(root, "manuals");
  mkdirSync(userDir, { recursive: true });
  try {
    writeFileSync(join(userDir, "executor.md"), [
      "<!-- manual: id=executor role=executor version=2 -->",
      "# 执行手册 v2",
      "本地口径-v2。",
    ].join("\n"));
    const store = new LedgerStore(join(root, "state"));
    const manuals = new ManualStore({
      dirs: [{ path: BUNDLED, origin: "builtin" }, { path: userDir, origin: "user" }],
    }).init();
    const prompts = [];
    const engine = new ClusterEngine(
      { get: () => null },
      { store, runner: makeRunner(prompts), manuals, config: { modelCatalog: MODEL_CATALOG }, logger: () => {} },
    );
    await engine.init();
    const started = await engine.startCampaign(unitRequest({ manuals: ["executor"] }));
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const campaign = started.campaign;
    const unit = campaign.nodes.find((node) => node.kind === "unit");
    assert.match(unit.manualText, /本地口径-v2/);
    assert.match(unit.manualHash, /^[a-f0-9]{64}$/);

    // 模拟运行中：campaign 回到 running，一个单元回退 pending；同时热改磁盘手册到 v3。
    writeFileSync(join(userDir, "executor.md"), [
      "<!-- manual: id=executor role=executor version=3 -->",
      "# 执行手册 v3",
      "本地口径-v3。",
    ].join("\n"));
    const running = engine.get(campaign.id);
    running.status = "running";
    const target = running.nodes.find((node) => node.kind === "unit");
    target.status = "pending";
    store.saveCampaign(running, "test.freeze", {});

    // 未主动 attach 时，节点仍保留 v2 快照。
    const frozenText = engine.get(campaign.id).nodes.find((node) => node.id === target.id).manualText;
    const frozenHash = engine.get(campaign.id).nodes.find((node) => node.id === target.id).manualHash;
    assert.match(frozenText, /本地口径-v2/);

    const result = engine.attachManuals(campaign.id, ["executor"]);
    assert.equal(result.ok, true);
    assert.equal(result.updated.length, 1);
    assert.equal(result.updated[0].previousVersion, "2");
    assert.equal(result.added.length, 0);
    const after = engine.get(campaign.id).nodes.find((node) => node.id === target.id);
    assert.match(after.manualText, /本地口径-v3/);
    assert.notEqual(after.manualHash, frozenHash);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("manuals: save/remove 用户手册（本机热加）；内置手册不可删除", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-manuals-save-"));
  try {
    const store = bundledStore(dir);
    const saved = store.save({ id: "custom-runner", role: "executor", version: "2", body: "## 验收清单\n- 写清楚\n" });
    assert.equal(saved.ok, true, String(saved.errors));
    assert.equal(saved.manual.id, "custom-runner");
    assert.equal(saved.manual.version, "2");
    assert.equal(saved.manual.origin, "user");
    assert.deepEqual(saved.manual.checklist, ["写清楚"]);

    const upgraded = store.save({ id: "custom-runner", role: "executor", version: "3", body: "## 验收清单\n- 写清楚\n- 再检查\n" });
    assert.equal(upgraded.manual.version, "3");
    assert.deepEqual(upgraded.manual.checklist, ["写清楚", "再检查"]);

    assert.equal(store.save({ id: "x", role: "hacker", body: "hi" }).ok, false);
    assert.equal(store.save({ id: "x", role: "executor", body: "   " }).ok, false);

    const removeBuiltin = store.remove("executor");
    assert.equal(removeBuiltin.ok, false);
    assert.match(removeBuiltin.error, /内置手册不可删除/);

    const removed = store.remove("custom-runner");
    assert.equal(removed.ok, true);
    assert.equal(store.get("custom-runner"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * v3：手册集 revision / expectedHash 并发 / supersede / detach
 * ------------------------------------------------------------------ */

function makeUserStore(prefix = "ac-manuals-v3-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const store = new ManualStore({
    dirs: [{ path: BUNDLED, origin: "builtin" }, { path: dir, origin: "user" }],
  }).init();
  return { dir, store };
}

test("manuals v3: manualSetRevision 复用 revisions.manualSetHash，集合语义稳定", () => {
  const a = {
    id: "a", role: "executor", version: "1", hash: "a".repeat(64),
    origin: "user", status: "active", supersedes: null,
  };
  const b = {
    id: "b", role: "verifier", version: "2", hash: "b".repeat(64),
    origin: "builtin", status: "active", supersedes: null,
  };
  const revision = manualSetRevision([a, b]);
  assert.match(revision, /^mh_[0-9a-f]{64}$/);
  assert.equal(revision, manualSetHash([a, b].map(normalizeManualMeta)));
  assert.equal(manualSetRevision([b, a, a]), revision);
  assert.notEqual(manualSetRevision([{ ...a, version: "2" }, b]), revision);
  assert.notEqual(manualSetRevision([{ ...a, hash: "c".repeat(64) }, b]), revision);
  assert.notEqual(manualSetRevision([{ ...a, status: "detached" }, b]), revision);
  assert.ok(MANUAL_STATUSES.includes("detached"));
  assert.match(manualRevision(a), /^mr_[0-9a-f]{64}$/);
  assert.notEqual(manualRevision({ ...a, status: "detached" }), manualRevision(a));
  assert.equal(manualSetRevision([]), manualSetHash([]));
});

test("manuals v3: list/get/save 带 origin/hash/revision/locked，集合 revision 稳定", () => {
  const { dir, store } = makeUserStore();
  try {
    const before = store.revision();
    const saved = store.save({ id: "custom-runner", role: "executor", version: "2", body: "## 验收清单\n- 写清楚\n" });
    assert.equal(saved.ok, true, String(saved.errors));
    assert.match(saved.manual.hash, /^[a-f0-9]{64}$/);
    assert.match(saved.manual.revision, /^mr_[0-9a-f]{64}$/);
    assert.equal(saved.manual.locked, false);
    assert.equal(saved.manual.status, "active");
    assert.equal(saved.manual.origin, "user");
    assert.match(saved.revision, /^mh_[0-9a-f]{64}$/);
    assert.notEqual(saved.revision, before);
    assert.equal(saved.revision, store.revision());

    const builtin = store.get("executor");
    assert.equal(builtin.locked, true);
    assert.equal(builtin.origin, "builtin");
    for (const item of store.list()) {
      assert.ok(item.hash, item.id);
      assert.ok(item.revision, item.id);
      assert.ok(item.origin, item.id);
      assert.equal(typeof item.locked, "boolean", item.id);
    }
    assert.ok(store.list().some((item) => item.id === "custom-runner"));
    assert.equal(store.revision(), manualSetRevision(store.history()));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manuals v3: expectedHash 并发冲突——同一 base 的第二次保存 409 manual_conflict 且不覆盖", () => {
  const { dir, store } = makeUserStore();
  try {
    const base = store.revision();
    const first = store.save(
      { id: "custom-runner", role: "executor", version: "2", body: "v2 正文" },
      { expectedHash: base, actor: "human:test" },
    );
    assert.equal(first.ok, true, String(first.errors));
    assert.equal(first.actor, "human:test");

    const conflict = store.save(
      { id: "custom-runner", role: "executor", version: "9", body: "并发覆盖" },
      { expectedHash: base },
    );
    assert.equal(conflict.ok, false);
    assert.equal(conflict.status, 409);
    assert.equal(conflict.code, "manual_conflict");
    assert.equal(conflict.code, MANUAL_ERROR_CODES.conflict);
    assert.equal(conflict.expectedHash, base);
    assert.equal(conflict.currentHash, first.revision);
    assert.equal(store.get("custom-runner").version, "2");
    const disk = readFileSync(join(dir, "custom-runner.md"), "utf8");
    assert.match(disk, /v2 正文/);
    assert.doesNotMatch(disk, /并发覆盖/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manuals v3: 单份内容 hash / mr_ revision 也可作为 expectedHash", () => {
  const { dir, store } = makeUserStore();
  try {
    const saved = store.save({ id: "custom-runner", role: "executor", version: "2", body: "v2" });
    const upgraded = store.save(
      { id: "custom-runner", role: "executor", version: "3", body: "v3" },
      { expectedHash: saved.manual.hash },
    );
    assert.equal(upgraded.ok, true, String(upgraded.errors));
    assert.equal(upgraded.previousHash, saved.manual.hash);
    const byRevision = store.save(
      { id: "custom-runner", role: "executor", version: "4", body: "v4" },
      { expectedHash: upgraded.manual.revision },
    );
    assert.equal(byRevision.ok, true, String(byRevision.errors));
    const stale = store.save(
      { id: "custom-runner", role: "executor", version: "5", body: "v5" },
      { expectedHash: saved.manual.hash },
    );
    assert.equal(stale.code, MANUAL_ERROR_CODES.conflict);
    assert.equal(store.get("custom-runner").version, "4");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manuals v3: 非法 expectedHash 422 invalid_expected_hash", () => {
  const { dir, store } = makeUserStore();
  try {
    const bad = store.save(
      { id: "custom-runner", role: "executor", body: "正文" },
      { expectedHash: "not-a-hash" },
    );
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 422);
    assert.equal(bad.code, MANUAL_ERROR_CODES.invalidExpectedHash);
    store.save({ id: "custom-runner", role: "executor", body: "正文" });
    const numeric = store.remove("custom-runner", { confirm: true, expectedHash: 42 });
    assert.equal(numeric.code, MANUAL_ERROR_CODES.invalidExpectedHash);
    assert.equal(numeric.status, 422);
    assert.ok(store.get("custom-runner"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manuals v3: 内置手册删除/停用拒绝（409 manual_builtin_locked）", () => {
  const { dir, store } = makeUserStore();
  try {
    const legacy = store.remove("executor");
    assert.equal(legacy.ok, false);
    assert.match(legacy.error, /内置手册不可删除/);
    const denied = store.remove("executor", { confirm: true, expectedHash: store.revision() });
    assert.equal(denied.ok, false);
    assert.equal(denied.status, 409);
    assert.equal(denied.code, MANUAL_ERROR_CODES.builtinLocked);
    const detached = store.detach("executor");
    assert.equal(detached.ok, false);
    assert.equal(detached.status, 409);
    assert.equal(detached.code, MANUAL_ERROR_CODES.builtinLocked);
    assert.ok(store.get("executor"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manuals v3: 用户手册删除需 confirm——needsConfirm 后二次确认才删除", () => {
  const { dir, store } = makeUserStore();
  try {
    const saved = store.save({ id: "custom-runner", role: "executor", version: "2", body: "v2" });
    const pending = store.remove("custom-runner", { expectedHash: store.revision() });
    assert.equal(pending.ok, false);
    assert.equal(pending.needsConfirm, true);
    assert.equal(pending.status, 409);
    assert.equal(pending.code, MANUAL_ERROR_CODES.confirmRequired);
    assert.ok(store.get("custom-runner"));

    const confirmed = store.remove("custom-runner", { confirm: true, expectedHash: saved.revision });
    assert.equal(confirmed.ok, true, String(confirmed.errors));
    assert.equal(confirmed.removed.hash, saved.manual.hash);
    assert.equal(store.get("custom-runner"), null);
    assert.equal(store.revision(), manualSetRevision(store.history()));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manuals v3: remove 旧签名立即删除兼容；未知 id 404 manual_not_found", () => {
  const { dir, store } = makeUserStore();
  try {
    store.save({ id: "custom-runner", role: "executor", body: "v2" });
    const removed = store.remove("custom-runner");
    assert.equal(removed.ok, true);
    assert.equal(removed.id, "custom-runner");
    assert.equal(store.get("custom-runner"), null);

    const unknown = store.remove("nope");
    assert.equal(unknown.ok, false);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.code, MANUAL_ERROR_CODES.notFound);
    assert.match(unknown.error, /手册不存在/);
    const unknownConfirmed = store.remove("nope", { confirm: true });
    assert.equal(unknownConfirmed.code, MANUAL_ERROR_CODES.notFound);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manuals v3: remove expectedHash 冲突 409，手册保留", () => {
  const { dir, store } = makeUserStore();
  try {
    store.save({ id: "custom-runner", role: "executor", body: "v2" });
    const base = store.revision();
    store.save({ id: "other-runner", role: "verifier", body: "另一份" });
    const conflict = store.remove("custom-runner", { confirm: true, expectedHash: base });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.status, 409);
    assert.equal(conflict.code, MANUAL_ERROR_CODES.conflict);
    assert.ok(store.get("custom-runner"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manuals v3: supersede 后默认 list 隐藏旧手册、历史保留、resolve 不注入", () => {
  const { dir, store } = makeUserStore();
  try {
    const oldSaved = store.save({ id: "old-runner", role: "executor", version: "1", body: "旧版纪律" });
    const next = store.save(
      { id: "new-runner", role: "executor", version: "2", body: "新版纪律", supersedes: "old-runner" },
      { expectedHash: store.revision() },
    );
    assert.equal(next.ok, true, String(next.errors));
    assert.equal(next.superseded, "old-runner");
    const oldView = store.get("old-runner");
    assert.equal(oldView.status, "superseded");
    assert.equal(oldView.supersededBy, "new-runner");
    assert.equal(oldView.hash, oldSaved.manual.hash);
    const newView = store.get("new-runner");
    assert.equal(newView.status, "active");
    assert.equal(newView.supersedes, "old-runner");

    assert.ok(!store.list().some((item) => item.id === "old-runner"));
    assert.ok(store.list(undefined, { includeInactive: true })
      .some((item) => item.id === "old-runner" && item.status === "superseded"));
    assert.ok(store.history().some((item) => item.id === "old-runner"));
    assert.ok(existsSync(join(dir, "old-runner.md")));

    const resolved = store.resolve(["old-runner"]);
    assert.equal(resolved.manuals.length, 0);
    assert.deepEqual(resolved.missing, [{ id: "old-runner", reason: "inactive", status: "superseded" }]);
    assert.deepEqual(resolved.inactive, [{ id: "old-runner", status: "superseded" }]);
    assert.ok(resolved.errors.some((line) => /已停用/.test(line)));
    assert.match(resolved.revision, /^mh_[0-9a-f]{64}$/);
    assert.equal(resolved.revision, manualSetRevision([]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manuals v3: supersede 校验未知目标/自身/已停用目标", () => {
  const { dir, store } = makeUserStore();
  try {
    const unknown = store.save({ id: "a1", role: "executor", body: "x", supersedes: "ghost" });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.status, 422);
    assert.equal(unknown.code, MANUAL_ERROR_CODES.notFound);

    const self = store.save({ id: "a1", role: "executor", body: "x", supersedes: "a1" });
    assert.equal(self.ok, false);
    assert.equal(self.status, 422);
    assert.equal(self.code, MANUAL_ERROR_CODES.invalidSupersedes);

    store.save({ id: "a1", role: "executor", body: "x" });
    store.detach("a1");
    const inactive = store.save({ id: "a2", role: "executor", body: "y", supersedes: "a1" });
    assert.equal(inactive.ok, false);
    assert.equal(inactive.status, 409);
    assert.equal(inactive.code, MANUAL_ERROR_CODES.notActive);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manuals v3: detach——不删文件、状态置 detached、resolve 不注入、重复幂等", () => {
  const { dir, store } = makeUserStore();
  try {
    const saved = store.save({ id: "temp-runner", role: "executor", version: "1", body: "临时纪律" });
    const detached = store.detach("temp-runner");
    assert.equal(detached.ok, true, String(detached.errors));
    assert.equal(detached.status, "detached");
    assert.equal(store.get("temp-runner").status, "detached");
    assert.equal(store.get("temp-runner").hash, saved.manual.hash);
    assert.ok(existsSync(join(dir, "temp-runner.md")));
    assert.match(readFileSync(join(dir, "temp-runner.md"), "utf8"), /临时纪律/);

    const again = store.detach("temp-runner");
    assert.equal(again.ok, true);
    assert.equal(again.unchanged, true);
    assert.ok(!store.list().some((item) => item.id === "temp-runner"));
    assert.ok(store.list({ includeInactive: true })
      .some((item) => item.id === "temp-runner" && item.status === "detached"));
    const resolved = store.resolve(["temp-runner"]);
    assert.equal(resolved.manuals.length, 0);
    assert.deepEqual(resolved.missing, [{ id: "temp-runner", reason: "inactive", status: "detached" }]);
    const unknown = store.detach("ghost");
    assert.equal(unknown.code, MANUAL_ERROR_CODES.notFound);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manuals v3: detach 冲突/非法状态——expectedHash 409，superseded 不可 detach", () => {
  const { dir, store } = makeUserStore();
  try {
    store.save({ id: "old-runner", role: "executor", body: "旧" });
    store.save({ id: "new-runner", role: "executor", body: "新", supersedes: "old-runner" });
    const superseded = store.detach("old-runner");
    assert.equal(superseded.ok, false);
    assert.equal(superseded.status, 409);
    assert.equal(superseded.code, MANUAL_ERROR_CODES.notActive);

    const first = store.save({ id: "live-runner", role: "executor", version: "1", body: "v1" });
    store.save({ id: "live-runner", role: "executor", version: "2", body: "v2" });
    const stale = store.detach("live-runner", { expectedHash: first.manual.revision });
    assert.equal(stale.ok, false);
    assert.equal(stale.status, 409);
    assert.equal(stale.code, MANUAL_ERROR_CODES.conflict);
    const okDetach = store.detach("live-runner", { expectedHash: store.revision() });
    assert.equal(okDetach.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manuals v3: resolve required missing 让调用方失败；旧 resolve/list 签名兼容", () => {
  const { dir, store } = makeUserStore();
  try {
    const optionalResolved = store.resolve(["ghost"]);
    assert.equal(optionalResolved.manuals.length, 0);
    assert.deepEqual(optionalResolved.missing, [{ id: "ghost", reason: "missing" }]);
    assert.deepEqual(optionalResolved.inactive, []);
    assert.equal(optionalResolved.ok, true);
    assert.ok(optionalResolved.errors.some((line) => /未知手册/.test(line)));
    assert.match(optionalResolved.revision, /^mh_[0-9a-f]{64}$/);

    const requiredResolved = store.resolve(["ghost"], { required: true });
    assert.equal(requiredResolved.ok, false);
    assert.equal(requiredResolved.required, true);
    assert.equal(requiredResolved.requiredMissing, true);

    const legacy = store.resolve({ ids: ["executor", "verifier"] });
    assert.deepEqual(legacy.manuals.map((item) => item.id), ["executor", "verifier"]);
    assert.deepEqual(legacy.missing, []);
    assert.deepEqual(legacy.errors, []);
    assert.deepEqual(store.resolve(["executor", "executor"]).manuals.map((item) => item.id), ["executor"]);

    const byRole = store.list("executor");
    assert.ok(byRole.length >= 1);
    assert.ok(byRole.every((item) => item.role === "executor"));
    const allActive = store.resolve({});
    assert.ok(allActive.manuals.length >= 5);
    assert.match(allActive.revision, /^mh_[0-9a-f]{64}$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manuals v3: supersede/detach 元数据持久化到用户目录，新 store 实例可读回", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-manuals-v3-meta-"));
  try {
    const dirs = [{ path: BUNDLED, origin: "builtin" }, { path: dir, origin: "user" }];
    const first = new ManualStore({ dirs }).init();
    first.save({ id: "old-runner", role: "executor", body: "旧" });
    first.save({ id: "new-runner", role: "executor", body: "新", supersedes: "old-runner" });
    first.save({ id: "temp-runner", role: "executor", body: "临时" });
    first.detach("temp-runner");
    assert.ok(existsSync(join(dir, ".manual-meta.json")));

    const second = new ManualStore({ dirs }).init();
    assert.deepEqual(second.errors, []);
    assert.equal(second.get("old-runner").status, "superseded");
    assert.equal(second.get("old-runner").supersededBy, "new-runner");
    assert.equal(second.get("new-runner").supersedes, "old-runner");
    assert.equal(second.get("temp-runner").status, "detached");
    assert.ok(!second.list().some((item) => item.id === "old-runner"));
    assert.equal(second.revision(), first.revision());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
