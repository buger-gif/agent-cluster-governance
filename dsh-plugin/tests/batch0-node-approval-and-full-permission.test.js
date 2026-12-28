// 长跑项目实测根因回归：
// 1) 宿主 workspace-write 预设写入会把会话 approval 重置成 ask（预设表 approval:"ask"），runner 子代理路径
//    此前未重设 never → approval/asked 无人应答挂死 407s+；现在 prepareNodePermission 强制 never 并回读验证。
// 2) 普通单件 start 支持显式 boundary.permission（默认不变，full 走 S3 供确需 ps/外网的执行器），team/batch 不假接。
import test from "node:test";
import assert from "node:assert/strict";
import { NodeRunner } from "../lib/runner.js";
import { normalizeTaskStart, translateTaskStart } from "../lib/task-entry.js";
import { buildPlan } from "../lib/planner.js";

function makeFakeHost({ appendWorks = true, resetPolicyAfterPreset = false } = {}) {
  const session = {
    id: "child-work-1",
    sandboxMode: "danger-full-access",
    approval: "ask",
    events: [],
    append(type, data) {
      if (type === "approval/policy" && !appendWorks) return;
      session.events.push({ type, data });
      if (type === "sandbox/mode") session.sandboxMode = data.mode;
      if (type === "approval/policy") session.approval = data.policy;
    },
  };
  const presetMap = {
    "read-only": { sandbox: "read-only", approval: "ask" },
    "workspace-write": { sandbox: "workspace-write", approval: "ask" },
    "danger-full-access": { sandbox: "danger-full-access", approval: "never" },
  };
  const permissionPresets = {
    resolve(name) { return presetMap[name] || null; },
    async set(s, name) {
      const p = presetMap[name];
      s.append("sandbox/mode", { mode: p.sandbox });
      // 宿主预设自带 approval 覆盖（实测根因）
      if (p.approval === "ask") s.append("approval/policy", { policy: "ask" });
      if (resetPolicyAfterPreset) s.approval = "ask";
    },
    current(s) { return s.sandboxMode === "danger-full-access" ? "danger-full-access" : s.sandboxMode; },
  };
  const approval = {
    effectivePolicy(s) { return s.approval; },
    setPolicy(a, p) { a.session.append("approval/policy", { policy: p }); },
  };
  const ctx = {
    get(name) {
      if (name === "permissionPresets") return permissionPresets;
      if (name === "approval") return approval;
      if (name === "agents") return { get: (id) => (id === session.id ? { id, session } : null) };
      if (name === "sandboxPolicy") return { resolve: () => ({ mode: session.sandboxMode }) };
      return null;
    },
  };
  return { ctx, session, approval };
}

function makeRunnerHarness(ctx) {
  const stopCalls = [];
  const fake = {
    ctx,
    clock: { now: () => 1700000000000 },
    logger: () => {},
    stopAttempt: async (attempt, reason) => { stopCalls.push(reason); attempt.stopped = true; },
    ensureNodeApprovalNever: NodeRunner.prototype.ensureNodeApprovalNever,
  };
  return { fake, stopCalls };
}

test("writeScope→workspace-write 预设后 approval 被重置 ask，prepareNodePermission 强制设回 never 且沙箱仍是 workspace-write", async () => {
  const { ctx, session } = makeFakeHost();
  const { fake } = makeRunnerHarness(ctx);
  const attempt = {};
  const receipt = await NodeRunner.prototype.prepareNodePermission.call(fake, {
    attempt, node: { permission: "workspace" }, sessionId: session.id,
  });
  assert.equal(receipt.presetName, "workspace-write");
  assert.equal(session.sandboxMode, "workspace-write", "沙箱档位不被 approval 修正改变");
  assert.equal(session.approval, "never", "预设覆盖 ask 后最终 approval 为 never，提权请求直接自动拒绝不挂起");
  assert.equal(attempt.permissionEvidence.presetName, "workspace-write");
});

test("approval=never 写入无效（回读仍是 ask）时 fail-closed：prepareNodePermission 抛错并 stopAttempt", async () => {
  const { ctx, session } = makeFakeHost({ appendWorks: false });
  // 确保 approval.setPolicy 回退也写不进去（模拟会话事件不可写）
  session.append = () => {};
  const { fake, stopCalls } = makeRunnerHarness(ctx);
  await assert.rejects(
    NodeRunner.prototype.prepareNodePermission.call(fake, { attempt: {}, node: { permission: "workspace" }, sessionId: session.id }),
    (err) => err?.code === "permission_preset_write_failed",
  );
  assert.deepEqual(stopCalls, ["permission"], "审批策略未确认时立即停子会话，绝不发任务等挂死");
});

test("boundary.permission 归一与组合边界：默认不变、full→S3 过 planner、team/batch/只读带写域明确 422", () => {
  const plainRead = normalizeTaskStart({ action: "start", goal: "只读核查", doneWhen: "有证据" });
  assert.equal(plainRead.ok, true);
  assert.equal("permission" in plainRead.value, false);
  assert.equal(translateTaskStart(plainRead.value).permission, "readonly");

  const fullRes = normalizeTaskStart({
    action: "start", goal: "执行 probe_review decide 发包", doneWhen: "probe_outcome.json 生成且命令返回 0",
    model: "deepseek-official/deepseek-v4.1-flash",
    boundary: { permission: "full", writeScope: ["work/direct_audit", "work/probes"] },
  });
  assert.equal(fullRes.ok, true, fullRes.error);
  assert.equal(fullRes.value.permission, "full");
  const translated = translateTaskStart(fullRes.value);
  assert.equal(translated.stage, "S3");
  assert.equal(translated.permission, "full");
  assert.equal(translated.units[0].permission, "full");
  assert.deepEqual(translated.units[0].writeScope, ["work/direct_audit", "work/probes"]);

  const built = buildPlan(translated, translated.units, []);
  assert.ok(!built.errors.some((e) => String(e).includes("permission")), `planner 权限规则不应拒绝 S3 full：${JSON.stringify(built.errors)}`);
  const builtS2 = buildPlan({ ...translated, stage: "S2" }, translated.units, []);
  assert.ok(builtS2.errors.some((e) => String(e).includes("permission full 仅允许 S3/S4")), "S2 下 full 必须被 planner 拒绝");

  const explicitWs = normalizeTaskStart({ action: "start", goal: "写本地文件", doneWhen: "文件在", boundary: { permission: "workspace", writeScope: ["work"] } });
  assert.equal(explicitWs.ok, true);
  assert.equal(translateTaskStart(explicitWs.value).permission, "workspace");
  assert.equal(translateTaskStart(explicitWs.value).stage, "S2");

  const badPerm = normalizeTaskStart({ action: "start", goal: "g", doneWhen: "d", boundary: { permission: "root" } });
  assert.equal(badPerm.ok, false);
  assert.equal(badPerm.field, "boundary.permission");

  const teamPerm = normalizeTaskStart({ action: "start", goal: "g", doneWhen: "d", teamId: "team-1", boundary: { permission: "full" } });
  assert.equal(teamPerm.ok, false);

  const batchPerm = normalizeTaskStart({ action: "start", goal: "g", doneWhen: "d", items: ["a"], boundary: { permission: "full" } });
  assert.equal(batchPerm.ok, false);

  const roWithScope = normalizeTaskStart({ action: "start", goal: "g", doneWhen: "d", boundary: { permission: "readonly", writeScope: ["work"] } });
  assert.equal(roWithScope.ok, false);
  assert.equal(roWithScope.field, "boundary.permission");
});
