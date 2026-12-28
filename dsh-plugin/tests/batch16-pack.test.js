// 打包改进（用户当轮拍板 1/2/3/4/6）专项回归：
// 1 证据 outside_write_scope 仅警告不阻断；2 cluster_task resume（非审批类可恢复、真人关口拒绝）；3 叶节点超时催办最多 2 次；4 Owner 窄 plugin_manager guard；6 原生 schedule_* 与 subagent_fork 归还 Owner 工具面。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { validateEvidenceProvenance } from "../lib/state-view.js";
import { createClusterTools } from "../lib/tools.js";
import { narrowTaskParameters, MANAGED_ROLE_ALLOW_CANDIDATES } from "../lib/role-tool-profile.js";
import { roleRule } from "../lib/role-rules.js";
import { createOwnerPluginManagerGuard, specForRoleProfile } from "../lib/role-surface.js";
import { NodeRunner } from "../lib/runner.js";
import { makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

const AT = "2026-12-25T15:50:00.000Z";

async function officialValidator() {
  try {
    const p = join(homedir(), ".dsh/runtime/node_modules/@deepseek-ai/dsh-tools/lib/types/json-schema.js");
    return (await import(pathToFileURL(p).href)).validateJsonSchemaValue;
  } catch { return null; }
}

test("1) 证据 provenance：不在 writeScope 内的真实引用 ok:true 且记入 warnings；跨 attempt 伪造与 hash 不符仍硬阻断", () => {
  const base = {
    writeScopes: ["work/out"],
    producer: { unitId: "u1", attemptId: "a0002", sessionId: "s-p" },
    verifier: { unitId: "v1", attemptId: "v0001", sessionId: "s-v" },
  };
  const r = validateEvidenceProvenance({
    ...base,
    evidence: [{ type: "file", ref: "work/reviews/review.md", producerAttemptId: "a0002" }],
  });
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.equal(r.problems.length, 0);
  assert.equal(r.warnings.length, 1);
  assert.equal(r.warnings[0].reason, "outside_write_scope");

  const cross = validateEvidenceProvenance({
    ...base,
    evidence: [{ type: "file", ref: "work/attempts/c/u2/a0002/fake.md", producerAttemptId: "a0002" }],
  });
  assert.equal(cross.ok, false, "跨 attempt 路径伪造仍阻断");
  assert.ok(cross.problems.some((p) => p.reason === "cross_attempt_forgery"));

  const stale = validateEvidenceProvenance({
    ...base,
    producer: { ...base.producer, retryHistory: [{ attemptId: "a0001" }] },
    evidence: [{ type: "file", ref: "work/out/a.md", producerAttemptId: "a0001" }],
  });
  assert.equal(stale.ok, false, "superseded 旧 attempt 引用仍阻断");
});

test("2) cluster_task action=resume：非审批 blocked 可恢复且过官方 schema；真人审批关口与跨区任务拒绝；窄 schema 含 resume", async (t) => {
  const validate = await officialValidator();
  const tmp = withTempDir("b16-resume-");
  t.after(() => tmp.cleanup());
  const wsPath = join(tmp.dir, "ws"); mkdirSync(wsPath, { recursive: true });
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  engine.disposed = false; engine.quarantined = false; engine.readOnly = false;
  assert.equal(engine.claimProjectOwner({ workspaceId: "ws-r", sessionId: "owner-r", agentName: "负责人" }).ok, true);

  const save = (id, status, extra = {}, ws = "ws-r", p = wsPath) => {
    store.saveCampaign({
      id, title: id, objective: "r", status, stage: "S2", workspaceId: ws, workspace: { id: ws, path: p },
      createdAt: AT, updatedAt: AT, nodes: [{ id: "u1", kind: "unit", status: status === "blocked" ? "failed" : "pending" }],
      units: [], reports: [], events: [], policy: {}, supervisor: { sessionId: "owner-r" }, ...extra,
    });
  };
  save("c-res-ok", "blocked", { blocked: { code: "NO_PROGRESS", reason: "超时停批", blockSeq: 1, category: "waiting_retry", retryable: true } });
  save("c-res-human", "awaiting-human", { awaitingReason: "请审批", approvals: [{ id: "ap1", state: "pending", action: "prod" }] });
  save("c-res-cross", "blocked", { blocked: { code: "NO_PROGRESS", reason: "x", blockSeq: 1 } }, "ws-other", join(tmp.dir, "other"));
  engine.schedule = () => ({ ok: true });

  const taskTool = createClusterTools({ engine, version: "test" }).find((x) => x.name === "cluster_task");
  const exec = { agent: { id: "owner-r", sessionId: "owner-r", cwd: wsPath } };

  const okR = await taskTool.execute({ action: "resume", taskId: "c-res-ok" }, exec);
  assert.equal(okR.ok, true, JSON.stringify(okR).slice(0, 250));
  assert.notEqual(okR.state, "blocked");
  if (validate) assert.deepEqual(validate(taskTool.output.schema, okR), []);

  const humR = await taskTool.execute({ action: "resume", taskId: "c-res-human" }, exec);
  assert.equal(humR.ok, false);
  assert.equal(humR.code, "RESUME_HUMAN_GATE_FORBIDDEN", JSON.stringify(humR).slice(0, 200));
  assert.equal(store.getCampaign("c-res-human").status, "awaiting-human", "真人关口状态未被改动");
  if (validate) assert.deepEqual(validate(taskTool.output.schema, humR), []);

  const crossR = await taskTool.execute({ action: "resume", taskId: "c-res-cross" }, exec);
  assert.equal(crossR.ok, false);
  assert.equal(crossR.code, "TASK_WORKSPACE_FORBIDDEN");
  if (validate) assert.deepEqual(validate(taskTool.output.schema, crossR), []);

  const narrow = narrowTaskParameters(taskTool.parameters, roleRule("projectOwner").task, "projectOwner");
  assert.ok(narrow.properties.action.enum.includes("resume"));
  assert.ok(narrow.properties.taskId && narrow.properties.reason);
});

test("3) 叶节点闲时催办最多触发 2 个窗口即停止重排，文案允许上级判断取消/重试", async (t) => {
  const timers = [];
  const steered = [];
  const runner = Object.create(NodeRunner.prototype);
  runner.clock = { setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout: () => {} };
  runner.logger = () => {};
  runner.steerNode = async (target, text) => { steered.push({ target, text }); return { deliveryState: "delivered" }; };
  const attempt = { controller: new AbortController() };
  const campaign = { id: "c-idle", nodes: [{ id: "u1", kind: "unit" }], supervisor: { sessionId: "owner-idle" } };
  const handle = runner.startIdleReminderTimer(attempt, campaign, { id: "u1", kind: "unit" }, 60000);
  assert.ok(handle, "叶节点 timer 已启动");
  for (let round = 0; round < 4; round += 1) {
    const pending = timers.splice(0, timers.length);
    for (const fn of pending) fn();
    await new Promise((r) => setImmediate(r));
  }
  handle.clear();
  assert.equal(steered.length, 2, `最多只发 2 次提醒（实际 ${steered.length}）`);
  assert.match(steered[0].text, /确认卡死可按规则取消/);
  assert.doesNotMatch(steered[0].text, /不要中止/);
  assert.doesNotMatch(steered[0].text, /本提醒不自动中止|最多提醒 2 次|确定性提醒|只提醒不拦截/);
});

test("3b) 信封修复续计时：已耗尽 2 个窗口后再次 startIdleReminderTimer 不重新 arm、不得发第 3 次", async () => {
  const timers = [];
  const steered = [];
  const runner = Object.create(NodeRunner.prototype);
  runner.clock = { setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout: () => {} };
  runner.logger = () => {};
  runner.steerNode = async (target, text) => { steered.push({ target, text }); return { deliveryState: "delivered" }; };
  const attempt = { controller: new AbortController() };
  const campaign = { id: "c-idle-repair", nodes: [{ id: "u1", kind: "unit" }], supervisor: { sessionId: "owner-idle" } };
  const node = { id: "u1", kind: "unit" };
  const handle = runner.startIdleReminderTimer(attempt, campaign, node, 60000);
  assert.ok(handle, "首轮 timer 已启动");
  for (let round = 0; round < 4; round += 1) {
    const pending = timers.splice(0, timers.length);
    for (const fn of pending) fn();
    await new Promise((r) => setImmediate(r));
  }
  handle.clear();
  assert.equal(steered.length, 2, "首轮最多发 2 次");
  assert.deepEqual(attempt.idleReminder.windows, [1, 2]);

  // 模拟 strictEnvelope 修复路径在同一 attempt 上再次启动计时：已有 2 窗口不得重新 arm。
  const repairHandle = runner.startIdleReminderTimer(attempt, campaign, node, 60000);
  assert.ok(repairHandle, "仍返回调用方需要的 {state, clear}");
  assert.equal(timers.length, 0, "耗尽 2 窗口后不再安排 timer");
  assert.deepEqual(repairHandle.state.windows, [1, 2], "windows 不再增长");
  repairHandle.clear();
  assert.doesNotThrow(() => repairHandle.clear(), "无 timer 时 clear 安全");
  for (let round = 0; round < 2; round += 1) {
    const pending = timers.splice(0, timers.length);
    for (const fn of pending) fn();
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(steered.length, 2, "不得出现第 3 次提醒");
  assert.deepEqual(attempt.idleReminder.windows, [1, 2]);
});

test("4 & 6) Owner 窄 plugin_manager guard：只放行本插件 set_plugin 与只读 list；schedule_* 与 subagent_fork 进 Owner 白名单", () => {
  const guard = createOwnerPluginManagerGuard();
  assert.equal(guard({ name: "bash", arguments: {} }), undefined);
  assert.equal(guard({ name: "plugin_manager", arguments: { action: "list_plugins" } }), undefined);
  assert.equal(guard({ name: "plugin_manager", arguments: { action: "list_bundles" } }), undefined);
  assert.equal(guard({ name: "plugin_manager", arguments: { action: "set_plugin", target: "include:dsh-agent-cluster", enabled: true } }), undefined);
  assert.equal(guard({ name: "plugin_manager", arguments: { action: "set_plugin", target: "dsh-agent-cluster", enabled: false } }), undefined);

  for (const bad of [
    { action: "set_plugin", target: "include:other-plugin", enabled: false },
    { action: "set_plugin", target: "include:dsh-agent-cluster" }, // 缺显式 boolean enabled
    { action: "install_bundle", target: "some-pkg" },
    { action: "remove_bundle", target: "dsh-agent-cluster" },
    { action: "set_version_exemption", target: "x", enabled: true },
  ]) {
    const r = guard({ name: "plugin_manager", arguments: bad });
    assert.ok(r && r.info?.code === "OWNER_PLUGIN_MANAGER_SCOPE_DENIED", JSON.stringify(bad) + " 必须被窄 guard 拒绝");
  }

  const spec = specForRoleProfile("projectOwner");
  for (const tool of ["plugin_manager", "schedule_create", "schedule_edit", "schedule_list", "schedule_view", "subagent_fork"]) {
    assert.ok(spec.allow.includes(tool), `Owner 白名单应含 ${tool}`);
  }
  assert.equal(spec.ownerPluginManagerGuard, true);
  assert.ok(!spec.shadowPromptSections.some((x) => x.name === "tool:schedule"), "schedule 工具提示段不再被遮蔽");
});
