import assert from "node:assert/strict";
import test from "node:test";
import { canonicalJson } from "../lib/ledger.js";
import { makeEnvelope, routeAllowed } from "../lib/messages.js";
import {
  CLUSTER_LIMIT_BOUNDS,
  DEFAULT_CLUSTER_LIMITS,
  MANAGEMENT_TOPOLOGIES,
  PERMISSIONS,
  STAGES,
  TOPOLOGY_ERROR_STATUS,
  TopologyError,
  depthLimitFor,
  isWithinWorkspace,
  normalizeClusterConfig,
  normalizePermissionValue,
  normalizeWorkspaceRoot,
  planChild,
  rollupView,
  routePlan,
  validateHierarchy,
} from "../lib/cluster-topology.js";

const WS = "/workspace/top";

function campaign(overrides = {}) {
  return {
    campaignId: "top",
    stage: "S3",
    permission: "workspace",
    supervisor: { sessionId: "s-top" },
    workspaceRoot: WS,
    childCount: 0,
    ...overrides,
  };
}

function topCampaign(overrides = {}) {
  return campaign(overrides);
}

function subCampaign(overrides = {}) {
  return campaign({
    campaignId: "subA",
    stage: "S2",
    permission: "readonly",
    supervisor: { sessionId: "s-suba" },
    workspaceRoot: `${WS}/subA`,
    ...overrides,
  });
}

function workerCampaign(overrides = {}) {
  return campaign({
    campaignId: "worker1",
    stage: "S1",
    permission: "readonly",
    supervisor: { sessionId: "s-w1" },
    workspaceRoot: `${WS}/subA/w1`,
    ...overrides,
  });
}

function dualConfig(overrides = {}) {
  return { topology: "dualLayer", workspaceRoot: WS, ...overrides };
}

function recursiveConfig(limits = {}, overrides = {}) {
  return { topology: "recursive", workspaceRoot: WS, limits, ...overrides };
}

function codes(result) {
  return result.errors.map((item) => item.code);
}

function hasCode(result, code) {
  return codes(result).includes(code);
}

function envelope(from, to, kind = "report") {
  return makeEnvelope({
    campaignId: "c1",
    from,
    to,
    kind,
    payload: { summary: "ok" },
    createdAt: "2026-12-15T00:00:00.000Z",
  });
}

/* ---------------- 配置 ---------------- */

test("normalizeClusterConfig 默认 flat + 默认 limits，不擅自开层级", () => {
  const result = normalizeClusterConfig();
  assert.equal(result.ok, true);
  assert.equal(result.config.topology, "flat");
  assert.deepEqual(result.config.limits, DEFAULT_CLUSTER_LIMITS);
  assert.equal(result.config.workspaceRoot, null);
  assert.ok(Object.isFrozen(result.config));
  assert.ok(Object.isFrozen(result.config.limits));
});

test("normalizeClusterConfig 接受 dualLayer/recursive 与自定义 limits，工作区归一", () => {
  const dual = normalizeClusterConfig(dualConfig());
  assert.equal(dual.ok, true);
  assert.equal(dual.config.topology, "dualLayer");
  const recursive = normalizeClusterConfig(recursiveConfig({ maxDepth: 5 }, { workspaceRoot: "/a/b/" }));
  assert.equal(recursive.ok, true);
  assert.equal(recursive.config.limits.maxDepth, 5);
  assert.equal(recursive.config.limits.maxCampaigns, DEFAULT_CLUSTER_LIMITS.maxCampaigns);
  assert.equal(recursive.config.workspaceRoot, "/a/b");
});

test("normalizeClusterConfig 未知 topology/字段/limit 一律拒绝", () => {
  const topology = normalizeClusterConfig({ topology: "mesh" });
  assert.equal(topology.ok, false);
  assert.ok(hasCode(topology, "unknown_topology"));
  const field = normalizeClusterConfig({ topology: "flat", hierarchical: true });
  assert.equal(field.ok, false);
  assert.ok(hasCode(field, "unknown_field"));
  const limit = normalizeClusterConfig({ limits: { maxWorkers: 3 } });
  assert.equal(limit.ok, false);
  assert.ok(hasCode(limit, "unknown_limit"));
  const notObject = normalizeClusterConfig([]);
  assert.equal(notObject.ok, false);
  assert.ok(hasCode(notObject, "config_invalid"));
});

test("normalizeClusterConfig 非法 limits 逐项 fail-closed", () => {
  const cases = [
    { maxDepth: 0 },
    { maxDepth: 9 },
    { maxDepth: 1.5 },
    { maxDepth: "3" },
    { maxCampaigns: 0 },
    { maxCampaigns: 1001 },
    { maxChildrenPerSupervisor: 0 },
    { maxChildrenPerSupervisor: 65 },
  ];
  for (const limits of cases) {
    const result = normalizeClusterConfig({ limits });
    assert.equal(result.ok, false, JSON.stringify(limits));
    assert.ok(hasCode(result, "limit_invalid"), JSON.stringify(limits));
  }
  assert.deepEqual(CLUSTER_LIMIT_BOUNDS.maxDepth, [1, 8]);
});

test("normalizeWorkspaceRoot 归一绝对路径、解析 . 与 ..、拒绝越根/相对路径/控制字符", () => {
  assert.equal(normalizeWorkspaceRoot("/a/b/").root, "/a/b");
  assert.equal(normalizeWorkspaceRoot("/a/b/../c").root, "/a/c");
  assert.equal(normalizeWorkspaceRoot("C:\\work\\sub\\").root, "C:/work/sub");
  assert.equal(normalizeWorkspaceRoot("/a//b/./c").root, "/a/b/c");
  assert.equal(normalizeWorkspaceRoot("/").root, "/");
  assert.equal(normalizeWorkspaceRoot("relative/path").code, "workspace_root_not_absolute");
  assert.equal(normalizeWorkspaceRoot("/../x").code, "workspace_root_escape");
  assert.equal(normalizeWorkspaceRoot("").code, "workspace_root_invalid");
  assert.equal(normalizeWorkspaceRoot(null).code, "workspace_root_invalid");
  assert.equal(normalizeWorkspaceRoot("/a/\u0000b").code, "workspace_root_invalid");
});

test("isWithinWorkspace 要求严格包含（相等、兄弟目录、父目录都不算）", () => {
  const inside = isWithinWorkspace(`${WS}/subA`, WS);
  assert.equal(inside.ok, true);
  assert.equal(inside.child, `${WS}/subA`);
  assert.equal(inside.parent, WS);
  assert.equal(isWithinWorkspace(`${WS}/subA/c`, WS).ok, true);
  assert.equal(isWithinWorkspace(WS, WS).code, "workspace_equal_parent");
  assert.equal(isWithinWorkspace("/workspace/top-sibling", WS).code, "workspace_outside_parent");
  assert.equal(isWithinWorkspace(`${WS}/subA`, `${WS}/subA/w1`).code, "workspace_outside_parent");
  assert.equal(isWithinWorkspace(`${WS}/subA/../..`, WS).code, "workspace_outside_parent");
});

/* ---------------- 父子层级校验 ---------------- */

test("validateHierarchy：flat 明确拒绝子 campaign", () => {
  const result = validateHierarchy({ config: { topology: "flat" }, parent: topCampaign(), child: subCampaign() });
  assert.equal(result.ok, false);
  assert.ok(hasCode(result, "flat_no_hierarchy"));
  assert.equal(result.depth, null);
});

test("validateHierarchy：dualLayer 正常双层通过并返回归一父子", () => {
  const result = validateHierarchy({
    config: dualConfig(),
    parent: topCampaign({ childCount: 2 }),
    child: subCampaign(),
    totalCampaigns: 4,
  });
  assert.deepEqual(codes(result), []);
  assert.equal(result.ok, true);
  assert.equal(result.topology, "dualLayer");
  assert.equal(result.depth, 1);
  assert.deepEqual(result.parentChain, ["top"]);
  assert.equal(result.parent.campaignId, "top");
  assert.equal(result.child.campaignId, "subA");
  assert.equal(result.child.permission, "readonly");
});

test("validateHierarchy：深度超限拒绝（dualLayer>1，recursive>maxDepth）", () => {
  const dual = validateHierarchy({
    config: dualConfig(),
    parent: topCampaign({ childCount: 1 }),
    child: subCampaign(),
    depth: 2,
    parentChain: ["grand", "top"],
  });
  assert.equal(dual.ok, false);
  assert.ok(hasCode(dual, "depth_exceeded"));

  const recursive = validateHierarchy({
    config: recursiveConfig({ maxDepth: 2 }),
    parent: topCampaign({ childCount: 1 }),
    child: subCampaign(),
    depth: 3,
    parentChain: ["root", "mid", "top"],
  });
  assert.equal(recursive.ok, false);
  assert.ok(hasCode(recursive, "depth_exceeded"));
});

test("validateHierarchy：parentChain 重复/末项非父/含 child 成环都拒绝", () => {
  const base = { config: dualConfig(), parent: topCampaign(), child: subCampaign(), depth: 2 };
  const duplicate = validateHierarchy({ ...base, parentChain: ["top", "top"] });
  assert.equal(duplicate.ok, false);
  assert.ok(hasCode(duplicate, "parent_chain_duplicate"));
  const incomplete = validateHierarchy({ ...base, parentChain: ["other"] });
  assert.equal(incomplete.ok, false);
  assert.ok(hasCode(incomplete, "parent_chain_incomplete"));
  const cycle = validateHierarchy({ ...base, parentChain: ["top", "subA"] });
  assert.equal(cycle.ok, false);
  assert.ok(hasCode(cycle, "parent_chain_cycle"));
  const invalid = validateHierarchy({ ...base, parentChain: [""] });
  assert.equal(invalid.ok, false);
  assert.ok(hasCode(invalid, "parent_chain_invalid"));
});

test("validateHierarchy：depth 必须与 parentChain 长度一致", () => {
  const mismatch = validateHierarchy({
    config: dualConfig(),
    parent: topCampaign(),
    child: subCampaign(),
    depth: 3,
    parentChain: ["top"],
  });
  assert.equal(mismatch.ok, false);
  assert.ok(hasCode(mismatch, "depth_chain_mismatch"));
  const invalid = validateHierarchy({
    config: dualConfig(),
    parent: topCampaign(),
    child: subCampaign(),
    depth: 0,
    parentChain: ["top"],
  });
  assert.equal(invalid.ok, false);
  assert.ok(hasCode(invalid, "depth_invalid"));
});

test("validateHierarchy：maxCampaigns 边界（49 可建、50 拒绝、负数非法）", () => {
  const config = dualConfig({ limits: { maxCampaigns: 50 } });
  const under = validateHierarchy({ config, parent: topCampaign({ childCount: 1 }), child: subCampaign(), totalCampaigns: 49 });
  assert.equal(under.ok, true);
  const at = validateHierarchy({ config, parent: topCampaign({ childCount: 1 }), child: subCampaign(), totalCampaigns: 50 });
  assert.equal(at.ok, false);
  assert.ok(hasCode(at, "max_campaigns_exceeded"));
  const invalid = validateHierarchy({ config, parent: topCampaign(), child: subCampaign(), totalCampaigns: -1 });
  assert.equal(invalid.ok, false);
  assert.ok(hasCode(invalid, "total_campaigns_invalid"));
});

test("validateHierarchy：maxChildrenPerSupervisor 边界（7 可建、8 拒绝）", () => {
  const config = dualConfig({ limits: { maxChildrenPerSupervisor: 8 } });
  const under = validateHierarchy({ config, parent: topCampaign({ childCount: 7 }), child: subCampaign() });
  assert.equal(under.ok, true);
  const at = validateHierarchy({ config, parent: topCampaign({ childCount: 8 }), child: subCampaign() });
  assert.equal(at.ok, false);
  assert.ok(hasCode(at, "max_children_exceeded"));
});

test("validateHierarchy：子工作区越界、相等、缺失、越根都拒绝", () => {
  const base = { config: dualConfig(), parent: topCampaign(), child: subCampaign() };
  const sibling = validateHierarchy({ ...base, child: subCampaign({ workspaceRoot: "/workspace/top-sibling" }) });
  assert.ok(hasCode(sibling, "workspace_outside_parent"));
  const equal = validateHierarchy({ ...base, child: subCampaign({ workspaceRoot: `${WS}/` }) });
  assert.ok(hasCode(equal, "workspace_equal_parent"));
  const missing = validateHierarchy({ ...base, child: subCampaign({ workspaceRoot: undefined }) });
  assert.ok(hasCode(missing, "workspace_missing"));
  const escape = validateHierarchy({ ...base, child: subCampaign({ workspaceRoot: "/../outside" }) });
  assert.ok(hasCode(escape, "workspace_root_escape"));
});

test("validateHierarchy：supervisor 会话缺失或复用父会话都拒绝", () => {
  const base = { config: dualConfig(), parent: topCampaign(), child: subCampaign() };
  const missing = validateHierarchy({ ...base, child: subCampaign({ supervisor: {} }) });
  assert.equal(missing.ok, false);
  assert.ok(hasCode(missing, "supervisor_session_missing"));
  const conflict = validateHierarchy({ ...base, child: subCampaign({ supervisor: { sessionId: "s-top" } }) });
  assert.equal(conflict.ok, false);
  assert.ok(hasCode(conflict, "supervisor_session_conflict"));
});

test("validateHierarchy：权限只降不升，别名归一，未知值拒绝", () => {
  const base = { config: dualConfig(), parent: topCampaign(), child: subCampaign() };
  const escalation = validateHierarchy({ ...base, child: subCampaign({ permission: "full" }) });
  assert.equal(escalation.ok, false);
  assert.ok(hasCode(escalation, "permission_escalation"));
  const alias = validateHierarchy({ ...base, child: subCampaign({ permission: "workspace-write" }) });
  assert.equal(alias.ok, true);
  assert.equal(alias.child.permission, "workspace");
  const downgrade = validateHierarchy({ ...base, child: subCampaign({ permission: "readonly" }) });
  assert.equal(downgrade.ok, true);
  const unknown = validateHierarchy({ ...base, child: subCampaign({ permission: "root" }) });
  assert.equal(unknown.ok, false);
  assert.ok(hasCode(unknown, "permission_invalid"));
});

test("validateHierarchy：stage 只降不升（S0..S4），未知 stage 拒绝", () => {
  const config = dualConfig();
  const escalation = validateHierarchy({
    config,
    parent: topCampaign({ stage: "S2" }),
    child: subCampaign({ stage: "S3" }),
  });
  assert.equal(escalation.ok, false);
  assert.ok(hasCode(escalation, "stage_escalation"));
  const equal = validateHierarchy({
    config,
    parent: topCampaign({ stage: "S2" }),
    child: subCampaign({ stage: "S2" }),
  });
  assert.equal(equal.ok, true);
  const unknown = validateHierarchy({ config, parent: topCampaign(), child: subCampaign({ stage: "S9" }) });
  assert.equal(unknown.ok, false);
  assert.ok(hasCode(unknown, "stage_invalid"));
});

test("validateHierarchy：父子同名、parentCampaignId 不一致、缺 campaignId 拒绝", () => {
  const base = { config: dualConfig(), parent: topCampaign(), child: subCampaign() };
  const same = validateHierarchy({ ...base, child: subCampaign({ campaignId: "top" }) });
  assert.equal(same.ok, false);
  assert.ok(hasCode(same, "campaign_id_conflict"));
  const mismatch = validateHierarchy({ ...base, child: subCampaign({ parentCampaignId: "other" }) });
  assert.equal(mismatch.ok, false);
  assert.ok(hasCode(mismatch, "parent_mismatch"));
  const missing = validateHierarchy({ ...base, child: subCampaign({ campaignId: undefined }) });
  assert.equal(missing.ok, false);
  assert.ok(hasCode(missing, "campaign_id_missing"));
});

/* ---------------- planChild ---------------- */

test("planChild：通过时输出冻结计划，parentChain 追加 child 自身", () => {
  const result = planChild({
    config: dualConfig(),
    parent: topCampaign({ childCount: 1 }),
    child: subCampaign(),
    totalCampaigns: 3,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.plan.campaignId, "subA");
  assert.equal(result.plan.parentCampaignId, "top");
  assert.equal(result.plan.depth, 1);
  assert.equal(result.plan.topology, "dualLayer");
  assert.equal(result.plan.permission, "readonly");
  assert.equal(result.plan.stage, "S2");
  assert.equal(result.plan.workspaceRoot, `${WS}/subA`);
  assert.deepEqual(result.plan.supervisor, { sessionId: "s-suba" });
  assert.deepEqual(result.plan.parentChain, ["top", "subA"]);
  assert.ok(Object.isFrozen(result.plan));
});

test("planChild：校验失败时 plan=null，errors 原样返回", () => {
  const result = planChild({ config: { topology: "flat" }, parent: topCampaign(), child: subCampaign() });
  assert.equal(result.ok, false);
  assert.equal(result.plan, null);
  assert.ok(result.errors.length > 0);
  assert.ok(hasCode(result, "flat_no_hierarchy"));
});

/* ---------------- 上卷 ---------------- */

function rollupChildren() {
  return [
    { campaignId: "c1", status: "completed", units: [{ status: "accepted" }, { status: "submitted" }], tokens: { input: 100, output: 20 }, lastReport: "done" },
    { campaignId: "c2", status: "failed", lastReport: "boom" },
    { campaignId: "c3", status: "blocked", lastReport: "need key" },
    { campaignId: "c4", status: "awaiting-human", lastReport: "approve" },
    { campaignId: "c5", status: "running", units: { total: 3, accepted: 1 }, lastReport: "working" },
    { campaignId: "c6", status: "cancelled" },
  ];
}

test("rollupView：计数、needsHuman 与固定 7 键", () => {
  const view = rollupView({ campaignId: "top" }, rollupChildren(), { maxChildChars: 300, maxChars: 2000 });
  assert.equal(view.total, 6);
  assert.equal(view.completed, 1);
  assert.equal(view.failed, 1);
  assert.equal(view.blocked, 1);
  assert.equal(view.awaitingHuman, 1);
  assert.deepEqual(view.needsHuman, ["c3", "c4"]);
  assert.equal(view.childSummaries.length, 6);
  assert.equal(view.childSummaries[0].units, "1/2");
  assert.deepEqual(view.childSummaries[0].tokens, { input: 100, output: 20 });
  assert.deepEqual(Object.keys(view).sort(), [
    "awaitingHuman",
    "blocked",
    "childSummaries",
    "completed",
    "failed",
    "needsHuman",
    "total",
  ]);
  assert.ok(Object.isFrozen(view));
});

test("rollupView：未知 units 用 ? 表示，不伪造 0", () => {
  const view = rollupView({ campaignId: "top" }, [{ campaignId: "c1", status: "running", units: "?" }]);
  assert.equal(view.childSummaries[0].units, "?");
  const malformed = rollupView({ campaignId: "top" }, [{ campaignId: "c1", status: "running", units: { total: 3, accepted: 9 } }]);
  assert.equal(malformed.childSummaries[0].units, "?");
});

test("rollupView：每个 child 摘要 ≤300 字符（超长汇报被截断）", () => {
  const view = rollupView(
    { campaignId: "top" },
    [{ campaignId: "w".repeat(100), status: "running", lastReport: "r".repeat(5000) }],
    { maxChildChars: 300 },
  );
  const summary = view.childSummaries[0];
  assert.ok(canonicalJson(summary).length <= 300, `实际 ${canonicalJson(summary).length}`);
  assert.ok(summary.lastReport.length < 5000);
  assert.equal(summary.id.length <= 80, true);
});

test("rollupView：整体 ≤2000 字符，绝不搬运 worker 全量消息", () => {
  const children = Array.from({ length: 8 }, (_, index) => ({
    campaignId: `w${index}`,
    status: "running",
    units: { total: 10, accepted: index },
    tokens: { input: 1_000_000, output: 2_000_000 },
    lastReport: "r".repeat(5000),
    messages: Array.from({ length: 50 }, () => `WORKER_RAW_SECRET_${index}`),
    reports: Array.from({ length: 50 }, () => ({ text: `WORKER_RAW_SECRET_${index}` })),
  }));
  const view = rollupView({ campaignId: "top" }, children, { maxChildChars: 300, maxChars: 2000 });
  assert.ok(canonicalJson(view).length <= 2000, `实际 ${canonicalJson(view).length}`);
  assert.equal(JSON.stringify(view).includes("WORKER_RAW_SECRET"), false);
  assert.equal(view.total, 8);
  assert.ok(view.childSummaries.length >= 1 && view.childSummaries.length <= 8);
  assert.deepEqual(view.childSummaries[0].tokens, { input: 1_000_000, output: 2_000_000 });
});

test("rollupView：children 超预算时只裁摘要，计数与 needsHuman 仍保留", () => {
  const children = Array.from({ length: 20 }, (_, index) => ({
    campaignId: `child-${index}-${"x".repeat(50)}`,
    status: "blocked",
    lastReport: "x".repeat(200),
  }));
  const view = rollupView({ campaignId: "top" }, children, { maxChildChars: 300, maxChars: 2000 });
  assert.ok(canonicalJson(view).length <= 2000, `实际 ${canonicalJson(view).length}`);
  assert.equal(view.total, 20);
  assert.equal(view.blocked, 20);
  assert.equal(view.needsHuman.length, 20);
  assert.ok(view.childSummaries.length < 20, `实际保留 ${view.childSummaries.length}`);
  for (const summary of view.childSummaries) assert.ok(canonicalJson(summary).length <= 300);
});

test("rollupView：非法输入抛 TopologyError，父 id 不一致 409", () => {
  assert.throws(() => rollupView(null, []), (error) => error instanceof TopologyError && error.code === "rollup_invalid");
  assert.throws(() => rollupView({}, []), (error) => error.code === "rollup_invalid");
  assert.throws(() => rollupView({ campaignId: "top" }, "nope"), (error) => error.code === "rollup_invalid");
  assert.throws(() => rollupView({ campaignId: "top" }, [null]), (error) => error.code === "rollup_invalid");
  assert.throws(() => rollupView({ campaignId: "top" }, [{ status: "running" }]), (error) => error.code === "rollup_invalid");
  assert.throws(
    () => rollupView({ campaignId: "top" }, [{ campaignId: "x", parentCampaignId: "other" }]),
    (error) => error instanceof TopologyError && error.code === "rollup_parent_mismatch" && error.status === 409,
  );
  assert.throws(() => rollupView({ campaignId: "top" }, [], { maxChildChars: 100 }), (error) => error.code === "rollup_invalid");
  assert.throws(() => rollupView({ campaignId: "top" }, [], { maxChildChars: 300, maxChars: 200 }), (error) => error.code === "rollup_invalid");
});

/* ---------------- 流转规则 ---------------- */

test("routePlan：flat 只有单层双向与人类侧", () => {
  const plan = routePlan("flat");
  assert.deepEqual(plan.up, ["node->supervisor"]);
  assert.deepEqual(plan.down, ["supervisor->node"]);
  assert.deepEqual(plan.human, ["human<->supervisor"]);
  assert.equal(plan.lateral, "forbidden");
  assert.ok(plan.notes.some((note) => note.includes("深度上限 0")));
  assert.ok(Object.isFrozen(plan));
});

test("routePlan：dualLayer 含父子监工与子监工↔worker，且声明 worker 不直连顶层", () => {
  const plan = routePlan("dualLayer");
  assert.ok(plan.up.includes("childSupervisor->parentSupervisor"));
  assert.ok(plan.up.includes("node->childSupervisor"));
  assert.ok(plan.down.includes("parentSupervisor->childSupervisor"));
  assert.ok(plan.down.includes("childSupervisor->node"));
  assert.deepEqual(plan.human, ["human<->topSupervisor"]);
  assert.ok(plan.notes.some((note) => note.includes("worker 不直连顶层")));
});

test("routePlan：recursive 说明 maxDepth 与 parentChain 复核，未知拓扑抛错", () => {
  const plan = routePlan("recursive");
  assert.ok(plan.notes.some((note) => note.includes("maxDepth")));
  assert.ok(plan.notes.some((note) => note.includes("parentChain")));
  assert.ok(plan.up.includes("childSupervisor->parentSupervisor"));
  assert.throws(() => routePlan("mesh"), (error) => error instanceof TopologyError && error.code === "unknown_topology");
});

test("depthLimitFor 与 normalizePermissionValue", () => {
  assert.equal(depthLimitFor("flat"), 0);
  assert.equal(depthLimitFor("dualLayer"), 1);
  assert.equal(depthLimitFor("recursive", { maxDepth: 5 }), 5);
  assert.equal(depthLimitFor("recursive"), DEFAULT_CLUSTER_LIMITS.maxDepth);
  assert.throws(() => depthLimitFor("mesh"), (error) => error.code === "unknown_topology");
  assert.equal(normalizePermissionValue("read-only"), "readonly");
  assert.equal(normalizePermissionValue("workspace-write"), "workspace");
  assert.equal(normalizePermissionValue("danger-full-access"), "full");
  assert.equal(normalizePermissionValue("root"), null);
  assert.equal(normalizePermissionValue(2), null);
});

/* ---------------- 假场景：top → subA → worker1/2 ---------------- */

function scenarioEnvelope(fromKind, fromId, toKind, toId, kind = "report") {
  return envelope({ kind: fromKind, id: fromId }, { kind: toKind, id: toId }, kind);
}

test("假场景 top→subA→worker1/2：双层建立、递归深度、跨层拒绝、双层上卷", () => {
  const config = recursiveConfig({ maxDepth: 3 });
  const top = topCampaign({ childCount: 1 });
  const subA = subCampaign({ childCount: 2, parentCampaignId: "top" });
  const worker1 = workerCampaign({ parentCampaignId: "subA" });
  const worker2 = workerCampaign({
    campaignId: "worker2",
    supervisor: { sessionId: "s-w2" },
    workspaceRoot: `${WS}/subA/w2`,
    parentCampaignId: "subA",
  });

  // 层级建立：top→subA（depth 1）、subA→worker1/2（depth 2）、worker1→deep（depth 3）
  const subPlan = validateHierarchy({ config, parent: top, child: subA, totalCampaigns: 2 });
  assert.equal(subPlan.ok, true, JSON.stringify(subPlan.errors));
  assert.equal(subPlan.depth, 1);
  const w1Plan = planChild({ config, parent: subA, child: worker1, depth: 2, parentChain: ["top", "subA"], totalCampaigns: 3 });
  assert.equal(w1Plan.ok, true, JSON.stringify(w1Plan.errors));
  assert.equal(w1Plan.plan.depth, 2);
  assert.deepEqual(w1Plan.plan.parentChain, ["top", "subA", "worker1"]);
  const w2Plan = planChild({ config, parent: subA, child: worker2, depth: 2, parentChain: ["top", "subA"], totalCampaigns: 4 });
  assert.equal(w2Plan.ok, true);
  const deep = workerCampaign({
    campaignId: "deep",
    stage: "S0",
    supervisor: { sessionId: "s-deep" },
    workspaceRoot: `${WS}/subA/w1/deep`,
    parentCampaignId: "worker1",
  });
  const deepPlan = planChild({
    config,
    parent: worker1,
    child: deep,
    depth: 3,
    parentChain: ["top", "subA", "worker1"],
    totalCampaigns: 5,
  });
  assert.equal(deepPlan.ok, true, JSON.stringify(deepPlan.errors));
  assert.equal(deepPlan.plan.depth, 3);
  const tooDeep = planChild({
    config,
    parent: deep,
    child: workerCampaign({ campaignId: "deeper", stage: "S0", supervisor: { sessionId: "s-deeper" }, workspaceRoot: `${WS}/subA/w1/deep/x`, parentCampaignId: "deep" }),
    depth: 4,
    parentChain: ["top", "subA", "worker1", "deep"],
    totalCampaigns: 6,
  });
  assert.equal(tooDeep.ok, false);
  assert.ok(hasCode(tooDeep, "depth_exceeded"));

  // 路由：worker 上报子监工、父监工下达都合法
  assert.equal(routeAllowed(scenarioEnvelope("node", "worker1", "childSupervisor", "subA"), { topology: "recursive", depth: 2 }).ok, true);
  assert.equal(routeAllowed(scenarioEnvelope("supervisor", "top", "childSupervisor", "subA", "directive"), { topology: "recursive", depth: 1 }).ok, true);
  assert.equal(routeAllowed(scenarioEnvelope("childSupervisor", "subA", "node", "worker1", "directive"), { topology: "recursive", depth: 2 }).ok, true);
  // 跨层：worker 直连顶层被拒；兄弟横向被拒
  const crossLayer = routeAllowed(scenarioEnvelope("node", "worker1", "supervisor", "top"), { topology: "recursive", depth: 2 });
  assert.equal(crossLayer.ok, false);
  assert.equal(crossLayer.code, "cross_layer_forbidden");
  assert.equal(routeAllowed(scenarioEnvelope("node", "worker1", "node", "worker2"), { topology: "recursive", depth: 2 }).code, "lateral_forbidden");
  // 深度 3 允许、4 拒绝
  assert.equal(routeAllowed(scenarioEnvelope("childSupervisor", "cs3", "node", "n3"), { topology: "recursive", depth: 3 }).ok, true);
  assert.equal(routeAllowed(scenarioEnvelope("childSupervisor", "cs3", "node", "n3"), { topology: "recursive", depth: 4 }).code, "depth_exceeded");

  // 双层上卷：子监工看 worker1/2，顶层只看 subA 一行摘要
  const subView = rollupView(subA, [
    { campaignId: "worker1", status: "completed", units: { total: 4, accepted: 4 }, tokens: { input: 900, output: 300 }, lastReport: "worker1 完成" },
    { campaignId: "worker2", status: "blocked", units: { total: 4, accepted: 2 }, tokens: { input: 500, output: 100 }, lastReport: "worker2 等密钥" },
  ]);
  assert.equal(subView.total, 2);
  assert.equal(subView.completed, 1);
  assert.equal(subView.blocked, 1);
  assert.deepEqual(subView.needsHuman, ["worker2"]);
  const subSummary = {
    campaignId: "subA",
    status: "awaiting-human",
    units: { total: 2, accepted: 0 },
    tokens: { input: subView.childSummaries.reduce((sum, item) => sum + item.tokens.input, 0), output: 0 },
    lastReport: `子监工上卷：completed=${subView.completed}, blocked=${subView.blocked}, needsHuman=${subView.needsHuman.join(",")}`,
  };
  const topView = rollupView(top, [subSummary], { maxChildChars: 300, maxChars: 2000 });
  assert.equal(topView.total, 1);
  assert.equal(topView.awaitingHuman, 1);
  assert.deepEqual(topView.needsHuman, ["subA"]);
  assert.ok(canonicalJson(topView).length <= 2000);
  // 顶层视图里没有 worker 全量汇报，只有 subA 一行
  assert.equal(JSON.stringify(topView).includes("worker1 完成"), false);
  assert.equal(JSON.stringify(topView).includes("worker2 等密钥"), false);
});
