import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { attemptRootOf, validateEvidenceProvenance } from "../lib/state-view.js";
import { makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

test("P1-1 工作区绝对证据路径规范化后通过；工作区外/.. 逃逸/跨 attempt/superseded/hash 仍拒绝", (t) => {
  const ws = withTempDir("agent-cluster-p1-prov-ws-");
  const outside = withTempDir("agent-cluster-p1-prov-out-");
  t.after(() => { ws.cleanup(); outside.cleanup(); });
  const realWorkspace = join(ws.dir, "realws");
  const aliasWorkspace = join(ws.dir, "aliasws");
  mkdirSync(join(realWorkspace, "work", "out"), { recursive: true });
  mkdirSync(join(realWorkspace, "work", "attempts", "c-p1", "u1", "a0001"), { recursive: true });
  mkdirSync(join(realWorkspace, "work", "attempts", "c-p1", "u2", "a0002"), { recursive: true });
  writeFileSync(join(realWorkspace, "work", "out", "a.md"), "ok\n");
  writeFileSync(join(outside.dir, "secret.txt"), "outside\n");
  symlinkSync(realWorkspace, aliasWorkspace);
  symlinkSync(join(outside.dir, "secret.txt"), join(realWorkspace, "escape.txt"));

  const campaignId = "c-p1";
  const producerRoot = attemptRootOf({ campaignId, unitId: "u1", attemptId: "a0002" });
  const producer = { campaignId, unitId: "u1", attemptId: "a0002", retryHistory: [{ attemptId: "a0001" }] };
  const verifier = { campaignId, unitId: "verify", attemptId: "a0003" };
  const manifest = { artifacts: [{ path: "work/out/a.md", hash: "abc123", attemptId: "a0002" }] };
  const validate = (ref, extra = {}) => validateEvidenceProvenance({
    evidence: [ref], producer, verifier, writeScopes: ["work/out/"], manifest,
    readOnlyRoots: [], workspaceRoot: realWorkspace, ...extra,
  });

  // 工作区内绝对路径（含 alias 根与 /private/tmp 类 canonical）归一后参与同一套校验。
  const absoluteInScope = join(realWorkspace, "work", "out", "a.md");
  assert.equal(validate({ type: "file", ref: absoluteInScope, producerAttemptId: "a0002" }).ok, true);
  assert.equal(
    validate({ type: "file", ref: join(aliasWorkspace, "work", "out", "a.md"), producerAttemptId: "a0002" }, { workspaceRoot: aliasWorkspace }).ok,
    true,
    "workspaceRoot 本身是 symlink 时仍按 canonical 归一",
  );
  assert.equal(validate({ type: "file", ref: "work/out/a.md", producerAttemptId: "a0002" }).ok, true, "相对路径不受影响");
  assert.equal(validate({ type: "file", ref: `${producerRoot}/out.md` }).ok, true, "attempt 根相对路径仍可引用");
  assert.equal(
    validate({ type: "file", ref: join(realWorkspace, "work", "attempts", "c-p1", "u1", "a0002", "out.md") }).ok,
    true,
    "工作区内 attempt 根绝对路径归一后可引用",
  );

  // 工作区外绝对路径、symlink 逃逸、.. 逃逸、跨 attempt、superseded、hash 不一致保持拒绝。
  const outsideAbs = join(outside.dir, "secret.txt");
  assert.equal(validate({ type: "file", ref: outsideAbs, producerAttemptId: "a0002" }).problems[0].reason, "invalid_path");
  assert.equal(
    validate({ type: "file", ref: join(realWorkspace, "escape.txt"), producerAttemptId: "a0002" }).problems[0].reason,
    "invalid_path",
    "symlink 指向工作区外必须拒绝",
  );
  assert.equal(validate({ type: "file", ref: "work/out/../secret.md", producerAttemptId: "a0002" }).problems[0].reason, "invalid_path");
  assert.equal(
    validate({ type: "file", ref: join(realWorkspace, "work", "attempts", "c-p1", "u2", "a0002", "x.md"), producerAttemptId: "a0002" }).problems[0].reason,
    "cross_attempt_forgery",
  );
  assert.equal(
    validate({ type: "file", ref: join(realWorkspace, "work", "attempts", "c-p1", "u1", "a0001", "old.md") }).problems[0].reason,
    "superseded_attempt",
  );
  assert.equal(
    validate({ type: "file", ref: absoluteInScope, producerAttemptId: "a0002", hash: "deadbeef" }).problems[0].reason,
    "hash_mismatch",
  );
  assert.equal(
    validate({ type: "file", ref: absoluteInScope, producerAttemptId: "a0002" }, { workspaceRoot: null }).problems[0].reason,
    "invalid_path",
    "未提供 workspaceRoot 时不接受任何绝对路径（旧纯函数兼容）",
  );
});

test("P1-1 engine provenance 闸门：工作区绝对路径通过，外部绝对路径即使无声明也不能借 legacy 旁路", async (t) => {
  const ws = withTempDir("agent-cluster-p1-eng-ws-");
  const outside = withTempDir("agent-cluster-p1-eng-out-");
  const state = withTempDir("agent-cluster-p1-eng-state-");
  t.after(() => { ws.cleanup(); outside.cleanup(); state.cleanup(); });
  const workspacePath = realpathSync(ws.dir);
  mkdirSync(join(workspacePath, "apps", "demo"), { recursive: true });
  writeFileSync(join(workspacePath, "apps", "demo", "report.md"), "ok\n");
  writeFileSync(join(outside.dir, "secret.txt"), "outside\n");
  const { engine } = makeEngine(state.dir, makeRunner());
  try {
    await engine.init();
    const campaign = {
      id: "c-p1-eng",
      workspace: { path: workspacePath },
      nodes: [
        {
          id: "u1", kind: "unit", title: "u1", status: "completed", attempts: 2, attemptId: "a0002",
          writeScope: "apps/demo/", retryHistory: [{ attemptId: "a0001" }],
        },
      ],
    };
    const verify = { id: "verify", kind: "verify", status: "running", attempts: 1, attemptId: "a0003", verifies: ["u1"], writeScope: "work/verify/" };
    const check = (ref) => engine.checkVerifyEvidenceProvenance(campaign, { ...verify, evidence: [ref] });
    assert.equal(check({ type: "file", ref: join(workspacePath, "apps", "demo", "report.md"), producerAttemptId: "a0002" }).ok, true);
    const external = check({ type: "file", ref: join(outside.dir, "secret.txt") });
    assert.equal(external.ok, false);
    assert.equal(external.problems[0].reason, "invalid_path");
    assert.equal(check({ type: "file", ref: "verify-legacy.md", note: "旧快照" }).ok, true, "相对路径旧快照兼容仍在");
  } finally {
    engine.disposed = true;
  }
});
