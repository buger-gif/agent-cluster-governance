import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  atomicWrite,
  parseArgs,
  planWorkspaceIdentityMigration,
  rollbackWorkspaceIdentityMigration,
  runWorkspaceIdentityMigration,
} from "../scripts/normalize-workspace-identity.js";

const SHA = (value) => createHash("sha256").update(value).digest("hex");

function writeJson(file, value, pretty = false) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value)}\n`);
}

function snapshotTree(root) {
  const result = {};
  const walk = (dir, prefix = "") => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile()) {
        const buffer = readFileSync(abs);
        result[rel] = {
          mode: statSync(abs).mode & 0o777,
          sha256: SHA(buffer),
          bytes: buffer.length,
          base64: buffer.toString("base64"),
        };
      }
    }
  };
  walk(root);
  return result;
}

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), "ac-workspace-identity-"));
  const instanceDir = join(root, "instance");
  const campaignsDir = join(instanceDir, "campaigns");
  mkdirSync(campaignsDir, { recursive: true });
  const workspaces = {
    a: join(root, "work", "a"),
    b: join(root, "work", "b"),
    c: join(root, "work", "c"),
    conflict: join(root, "work", "conflict"),
    unmapped: join(root, "work", "unmapped"),
  };
  const ids = {
    a: "11111111-1111-4111-8111-111111111111",
    b: "22222222-2222-4222-8222-222222222222",
    c: "33333333-3333-4333-8333-333333333333",
    conflict: "44444444-4444-4444-8444-444444444444",
  };
  writeJson(join(root, "workspace.json"), {
    tables: {
      workspaces: {
        [ids.a]: { path: workspaces.a, title: "A" },
        [ids.b]: { path: workspaces.b, title: "B" },
        [ids.c]: { path: workspaces.c, title: "C" },
        [ids.conflict]: { path: workspaces.conflict, title: "Conflict" },
      },
    },
  }, true);

  const sameEntry = { primary: { sessionId: "s-a", name: "A", updatedAt: "2026-12-23T00:00:00.000Z" } };
  writeJson(join(instanceDir, "project-owners.json"), {
    version: 1,
    seq: 12,
    epoch: 7,
    workspaces: {
      [workspaces.a]: sameEntry,
      [workspaces.b]: { primary: { sessionId: "s-b" } },
      [workspaces.conflict]: { primary: { sessionId: "s-conflict-alias" } },
      [ids.conflict]: { primary: { sessionId: "s-conflict-target" } },
      [workspaces.unmapped]: { primary: { sessionId: "s-unmapped" } },
      [ids.a]: sameEntry,
    },
  });

  writeJson(join(instanceDir, "ui-hidden.json"), {
    version: 1,
    hidden: { "project:keep-hidden": { note: "untouched" } },
    hiddenProjects: {
      [`project:${workspaces.a}`]: { note: "alias-a" },
      [`project:${workspaces.c}`]: { note: "alias-c" },
      [`project:${ids.c}`]: { note: "uuid-c" },
      [`project:${workspaces.b}`]: { note: "alias-b" },
      "project:/tmp/not-registered": { note: "unmapped" },
      [`project:${ids.conflict}`]: { note: "uuid-conflict" },
    },
  });

  writeJson(join(instanceDir, "teams.json"), {
    version: 1,
    teams: [
      { id: "t1", workspaceId: workspaces.a, workspacePath: workspaces.a },
      { id: "t2", workspaceId: ids.b, workspacePath: workspaces.b },
      { id: "t3", workspaceId: workspaces.unmapped, workspacePath: workspaces.unmapped },
      { id: "t4", workspacePath: workspaces.a },
    ],
  });

  writeJson(join(campaignsDir, "c1.json"), {
    id: "c1",
    workspace: { path: workspaces.b, id: workspaces.b },
    workspaceId: workspaces.b,
    workspaceBindings: { workspace: workspaces.b },
    requestSnapshot: { workspace: { id: workspaces.b, path: workspaces.b } },
    nodes: [{ workspaceId: workspaces.b }],
    lifecycleRetirement: { workspaces: [{ workspaceId: workspaces.b }] },
  }, true);
  writeJson(join(campaignsDir, "c2.json"), {
    id: "c2",
    workspace: { path: workspaces.a, id: workspaces.a },
    workspaceBindings: { workspace: workspaces.a },
  }, true);
  writeJson(join(campaignsDir, "c3.json"), {
    id: "c3",
    workspace: { path: workspaces.unmapped, id: workspaces.unmapped },
    workspaceBindings: { workspace: workspaces.unmapped },
  }, true);
  writeJson(join(campaignsDir, "c4.json"), {
    id: "c4",
    workspaceId: null,
    workspace: { path: workspaces.b, id: null, workspaceId: workspaces.b },
  }, true);

  writeJson(join(instanceDir, "state.json"), {
    version: 3,
    indexVersion: 2,
    instanceId: "default",
    head: { id: "head-1", seq: 3 },
    seq: 9,
    campaigns: {
      c1: { id: "c1", workspace: workspaces.b, workspaceId: workspaces.b, phase: "running" },
      c2: { id: "c2", workspace: workspaces.a, workspaceId: null, phase: "running" },
      c3: { id: "c3", workspace: workspaces.unmapped, workspaceId: null, phase: "running" },
      c4: { id: "c4", workspace: workspaces.b, workspaceId: null, phase: "running" },
    },
  }, true);

  chmodSync(join(instanceDir, "project-owners.json"), 0o640);
  chmodSync(join(instanceDir, "state.json"), 0o600);
  chmodSync(join(campaignsDir, "c1.json"), 0o640);

  return {
    root,
    instanceDir,
    workspacesFile: join(root, "workspace.json"),
    workspaces,
    ids,
    originalSnapshot: snapshotTree(instanceDir),
  };
}

function cleanup(fixture) {
  rmSync(fixture.root, { recursive: true, force: true });
}

test("atomicWrite 写失败只清理临时文件，保留目标原字节与权限", () => {
  const root = mkdtempSync(join(tmpdir(), "ac-atomic-write-"));
  const target = join(root, "state.json");
  let tempPath = null;
  try {
    writeFileSync(target, "ORIGINAL-BYTES");
    chmodSync(target, 0o600);
    const failWrite = (tmp, buffer) => {
      tempPath = tmp;
      writeFileSync(tmp, Buffer.from(buffer).subarray(0, 5));
      throw new Error("simulated ENOSPC during write");
    };
    assert.throws(
      () => atomicWrite(target, Buffer.from("NEW-COMPLETE-REPLACEMENT"), 0o600, { writeFileSync: failWrite }),
      /simulated ENOSPC/,
    );
    assert.equal(readFileSync(target, "utf8"), "ORIGINAL-BYTES", "失败写入不得覆盖目标");
    assert.equal(statSync(target).mode & 0o777, 0o600, "目标权限不得变化");
    assert.ok(tempPath, "应经过临时文件写入");
    assert.equal(existsSync(tempPath), false, "失败后临时文件必须清理");
    assert.deepEqual(readdirSync(root), ["state.json"], "目录不残留 tmp");

    assert.throws(
      () => atomicWrite(target, Buffer.from("NEW-COMPLETE-REPLACEMENT"), 0o600, {
        renameSync: () => { throw new Error("simulated rename failure"); },
      }),
      /simulated rename failure/,
    );
    assert.equal(readFileSync(target, "utf8"), "ORIGINAL-BYTES", "rename 失败不得覆盖目标");
    assert.deepEqual(readdirSync(root), ["state.json"], "rename 失败也不残留 tmp");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

test("dry-run 只读：报告完整计数、不写实例、不建备份目录", () => {
  const fixture = makeFixture();
  try {
    const backup = join(fixture.root, "dry-run-backup");
    const report = runWorkspaceIdentityMigration({
      instanceDir: fixture.instanceDir,
      workspacesFile: fixture.workspacesFile,
      apply: false,
      backupDir: backup,
    });
    assert.equal(report.ok, true);
    assert.equal(report.mode, "dry-run");
    assert.equal(report.readOnly, true);
    assert.equal(report.applied, false);
    assert.equal(report.backup, null);
    assert.deepEqual(report.writtenFiles, []);
    assert.equal(report.totals.filesChanged, 7);
    assert.equal(report.totals.fieldsChanged, 12);
    assert.equal(report.totals.renamed, 10);
    assert.equal(report.totals.merged, 2);
    assert.equal(report.totals.conflicts, 1);
    assert.equal(report.files.projectOwners.counts.renamed, 1);
    assert.equal(report.files.projectOwners.counts.merged, 1);
    assert.equal(report.files.projectOwners.counts.conflicts, 1);
    assert.deepEqual(report.files.projectOwners.unmapped, [{ value: fixture.workspaces.unmapped, count: 1 }]);
    assert.equal(report.files.uiHidden.counts.renamed, 2);
    assert.equal(report.files.uiHidden.counts.merged, 1);
    assert.equal(report.files.teams.counts.renamed, 1);
    assert.equal(report.files.campaigns.scanned, 4);
    assert.equal(report.files.campaigns.changedFiles.length, 3);
    assert.equal(report.files.campaigns.counts.renamed, 4);
    assert.equal(report.files.state.counts.renamed, 2);
    assert.equal(Object.hasOwn(report.files.projectOwners, "pending"), false);
    assert.equal(JSON.stringify(report).includes("originalBuffer"), false);
    assert.equal(JSON.stringify(report).includes("nextBuffer"), false);
    assert.equal(report.conflicts.length, 1);
    assert.equal(report.conflicts[0].file, "project-owners.json");
    assert.equal(report.errors.length, 0);
    assert.deepEqual(report.pendingFiles, [
      "project-owners.json",
      "ui-hidden.json",
      "teams.json",
      "campaigns/c1.json",
      "campaigns/c2.json",
      "campaigns/c4.json",
      "state.json",
    ]);
    assert.equal(existsSync(backup), false);
    assert.deepEqual(snapshotTree(fixture.instanceDir), fixture.originalSnapshot);
    // 独立的只读规划入口与 run 的 dry-run 计划一致。
    const planned = planWorkspaceIdentityMigration({
      instanceDir: fixture.instanceDir,
      workspacesFile: fixture.workspacesFile,
    });
    assert.equal(planned.ok, true);
    assert.equal(planned.totals.filesChanged, 7);
    assert.deepEqual(snapshotTree(fixture.instanceDir), fixture.originalSnapshot);
  } finally {
    cleanup(fixture);
  }
});

test("apply：先备份原文件再改写；冲突跳过；合并与目标键保留；幂等", () => {
  const fixture = makeFixture();
  try {
    const backup = join(fixture.root, "backup");
    const report = runWorkspaceIdentityMigration({
      instanceDir: fixture.instanceDir,
      workspacesFile: fixture.workspacesFile,
      apply: true,
      backupDir: backup,
    });
    assert.equal(report.ok, true);
    assert.equal(report.mode, "apply");
    assert.equal(report.applied, true);
    assert.equal(report.writtenFiles.length, 7);
    assert.equal(report.verification.ok, true);
    assert.equal(report.verification.checked, 7);
    assert.equal(report.backup.created, true);
    assert.equal(report.backup.files.length, 7);

    const manifest = readJson(join(backup, "manifest.json"));
    assert.equal(manifest.files.length, 7);
    assert.equal(manifest.instanceDir, fixture.instanceDir);
    assert.equal(statSync(backup).mode & 0o777, 0o700, "备份根目录必须是私有目录");
    assert.equal(statSync(join(backup, "files")).mode & 0o777, 0o700, "备份文件目录必须是私有目录");
    assert.equal(statSync(join(backup, "manifest.json")).mode & 0o777, 0o600, "manifest 不得放宽权限");
    for (const entry of manifest.files) {
      const original = fixture.originalSnapshot[entry.path];
      const backupBytes = readFileSync(join(backup, "files", ...entry.path.split("/")));
      const backupFile = join(backup, "files", ...entry.path.split("/"));
      assert.equal(SHA(backupBytes), entry.sha256);
      assert.equal(backupBytes.length, entry.bytes);
      assert.equal(entry.sha256, original.sha256);
      assert.equal(entry.appliedSha256, SHA(readFileSync(join(fixture.instanceDir, ...entry.path.split("/")))));
      assert.equal(statSync(backupFile).mode & 0o777, original.mode, "备份文件权限必须与源文件权限一致");
      assert.equal(statSync(dirname(backupFile)).mode & 0o777, 0o700, "备份子目录必须是 700");
    }

    // project-owners：同名同内容合并、目标不存在重键、内容不同冲突跳过。
    const owners = readJson(join(fixture.instanceDir, "project-owners.json"));
    assert.equal(owners.seq, 12);
    assert.equal(owners.epoch, 7);
    assert.equal(owners.workspaces[fixture.ids.b].primary.sessionId, "s-b");
    assert.equal(Object.hasOwn(owners.workspaces, fixture.workspaces.b), false);
    assert.equal(Object.hasOwn(owners.workspaces, fixture.workspaces.a), false);
    assert.equal(owners.workspaces[fixture.ids.a].primary.sessionId, "s-a");
    assert.equal(owners.workspaces[fixture.workspaces.conflict].primary.sessionId, "s-conflict-alias");
    assert.equal(owners.workspaces[fixture.ids.conflict].primary.sessionId, "s-conflict-target");
    assert.equal(owners.workspaces[fixture.workspaces.unmapped].primary.sessionId, "s-unmapped");

    // ui-hidden：别名键重键/合并，UUID 条目与其它键都不丢。
    const hidden = readJson(join(fixture.instanceDir, "ui-hidden.json"));
    assert.deepEqual(hidden.hidden, { "project:keep-hidden": { note: "untouched" } });
    assert.equal(Object.hasOwn(hidden.hiddenProjects, `project:${fixture.workspaces.a}`), false);
    assert.equal(hidden.hiddenProjects[`project:${fixture.ids.a}`].note, "alias-a");
    assert.equal(hidden.hiddenProjects[`project:${fixture.ids.b}`].note, "alias-b");
    assert.equal(hidden.hiddenProjects[`project:${fixture.ids.c}`].note, "uuid-c");
    assert.equal(Object.hasOwn(hidden.hiddenProjects, `project:${fixture.workspaces.c}`), false);
    assert.equal(hidden.hiddenProjects["project:/tmp/not-registered"].note, "unmapped");
    assert.equal(hidden.hiddenProjects[`project:${fixture.ids.conflict}`].note, "uuid-conflict");

    // teams：只改 workspaceId，workspacePath 不动，缺字段不凭 workspacePath 新增。
    const teams = readJson(join(fixture.instanceDir, "teams.json"));
    assert.equal(teams.teams[0].workspaceId, fixture.ids.a);
    assert.equal(teams.teams[0].workspacePath, fixture.workspaces.a);
    assert.equal(teams.teams[1].workspaceId, fixture.ids.b);
    assert.equal(teams.teams[2].workspaceId, fixture.workspaces.unmapped);
    assert.equal(Object.hasOwn(teams.teams[3], "workspaceId"), false);

    // campaigns：只迁移指定字段；嵌套快照/绑定/nodes 等保留原值。
    const c1 = readJson(join(fixture.instanceDir, "campaigns", "c1.json"));
    assert.equal(c1.workspaceId, fixture.ids.b);
    assert.equal(c1.workspace.id, fixture.ids.b);
    assert.equal(c1.workspace.path, fixture.workspaces.b);
    assert.equal(c1.workspaceBindings.workspace, fixture.workspaces.b);
    assert.equal(c1.requestSnapshot.workspace.id, fixture.workspaces.b);
    assert.equal(c1.nodes[0].workspaceId, fixture.workspaces.b);
    assert.equal(c1.lifecycleRetirement.workspaces[0].workspaceId, fixture.workspaces.b);
    const c2 = readJson(join(fixture.instanceDir, "campaigns", "c2.json"));
    assert.equal(c2.workspace.id, fixture.ids.a);
    assert.equal(c2.workspace.path, fixture.workspaces.a);
    const c4 = readJson(join(fixture.instanceDir, "campaigns", "c4.json"));
    assert.equal(c4.workspaceId, null);
    assert.equal(c4.workspace.id, null);
    assert.equal(c4.workspace.workspaceId, fixture.ids.b);
    assert.equal(readJson(join(fixture.instanceDir, "campaigns", "c3.json")).workspace.id, fixture.workspaces.unmapped);

    // state：索引 workspaceId 由完整 campaign/自身映射归一；workspace 路径与其它字段不动。
    const state = readJson(join(fixture.instanceDir, "state.json"));
    assert.equal(state.head.seq, 3);
    assert.equal(state.seq, 9);
    assert.equal(state.campaigns.c1.workspaceId, fixture.ids.b);
    assert.equal(state.campaigns.c1.workspace, fixture.workspaces.b);
    assert.equal(state.campaigns.c2.workspaceId, fixture.ids.a);
    assert.equal(state.campaigns.c2.workspace, fixture.workspaces.a);
    assert.equal(state.campaigns.c3.workspaceId, null);
    assert.equal(state.campaigns.c4.workspaceId, null);

    // 格式与 mode 保持。
    const ownersText = readFileSync(join(fixture.instanceDir, "project-owners.json"), "utf8");
    assert.equal(ownersText.split("\n").length, 2);
    assert.equal(ownersText.endsWith("\n"), true);
    const stateText = readFileSync(join(fixture.instanceDir, "state.json"), "utf8");
    assert.equal(stateText.includes('\n  "version"'), true);
    assert.equal(statSync(join(fixture.instanceDir, "project-owners.json")).mode & 0o777, 0o640);
    assert.equal(statSync(join(fixture.instanceDir, "state.json")).mode & 0o777, 0o600);
    assert.equal(statSync(join(fixture.instanceDir, "campaigns", "c1.json")).mode & 0o777, 0o640);

    // 第二次 apply 幂等：0 改动、不建备份、文件字节不变。
    const afterFirst = snapshotTree(fixture.instanceDir);
    const backup2 = join(fixture.root, "backup2");
    const second = runWorkspaceIdentityMigration({
      instanceDir: fixture.instanceDir,
      workspacesFile: fixture.workspacesFile,
      apply: true,
      backupDir: backup2,
    });
    assert.equal(second.ok, true);
    assert.equal(second.totals.filesChanged, 0);
    assert.equal(second.totals.renamed, 0);
    assert.equal(second.totals.merged, 0);
    assert.equal(second.totals.conflicts, 1);
    assert.deepEqual(second.writtenFiles, []);
    assert.equal(second.backup.created, false);
    assert.equal(existsSync(backup2), false);
    assert.deepEqual(snapshotTree(fixture.instanceDir), afterFirst);
  } finally {
    cleanup(fixture);
  }
});

test("apply 的备份目录拒绝符号链接", () => {
  const fixture = makeFixture();
  try {
    const realDir = join(fixture.root, "backup-real");
    const linkPath = join(fixture.root, "backup-link");
    mkdirSync(realDir);
    symlinkSync(realDir, linkPath, "dir");
    const report = runWorkspaceIdentityMigration({
      instanceDir: fixture.instanceDir,
      workspacesFile: fixture.workspacesFile,
      apply: true,
      backupDir: linkPath,
    });
    assert.equal(report.ok, false);
    assert.equal(report.error.code, "backup_path_symlink");
    assert.deepEqual(snapshotTree(fixture.instanceDir), fixture.originalSnapshot, "拒绝时不写实例");
  } finally {
    cleanup(fixture);
  }
});

test("rollback：从备份逐字节恢复并校验；锁、缺失/损坏备份、缺 backup 参数均拒绝写入", () => {
  const fixture = makeFixture();
  try {
    // --apply 缺 --backup：CLI 解析和导出函数都拒绝。
    const parsed = parseArgs(["--instance", fixture.instanceDir, "--workspaces", fixture.workspacesFile, "--apply"]);
    assert.equal(parsed.errors.some((item) => item.code === "backup_required"), true);
    const noBackup = runWorkspaceIdentityMigration({
      instanceDir: fixture.instanceDir,
      workspacesFile: fixture.workspacesFile,
      apply: true,
    });
    assert.equal(noBackup.ok, false);
    assert.equal(noBackup.error.code, "backup_required");
    assert.deepEqual(snapshotTree(fixture.instanceDir), fixture.originalSnapshot);

    // writer.lock 拒绝 apply。
    writeFileSync(join(fixture.instanceDir, "writer.lock"), "locked\n");
    const lockedApply = runWorkspaceIdentityMigration({
      instanceDir: fixture.instanceDir,
      workspacesFile: fixture.workspacesFile,
      apply: true,
      backupDir: join(fixture.root, "locked-backup"),
    });
    assert.equal(lockedApply.ok, false);
    assert.equal(lockedApply.error.code, "writer_lock_present");
    assert.equal(existsSync(join(fixture.root, "locked-backup")), false);
    rmSync(join(fixture.instanceDir, "writer.lock"));
    assert.deepEqual(snapshotTree(fixture.instanceDir), fixture.originalSnapshot);

    // 非空备份目录拒绝覆盖。
    const occupiedBackup = join(fixture.root, "occupied-backup");
    mkdirSync(occupiedBackup);
    writeFileSync(join(occupiedBackup, "keep.txt"), "keep\n");
    const occupied = runWorkspaceIdentityMigration({
      instanceDir: fixture.instanceDir,
      workspacesFile: fixture.workspacesFile,
      apply: true,
      backupDir: occupiedBackup,
    });
    assert.equal(occupied.ok, false);
    assert.equal(occupied.error.code, "backup_dir_not_empty");
    assert.equal(readFileSync(join(occupiedBackup, "keep.txt"), "utf8"), "keep\n");
    assert.deepEqual(snapshotTree(fixture.instanceDir), fixture.originalSnapshot);

    const backup = join(fixture.root, "backup");
    const applied = runWorkspaceIdentityMigration({
      instanceDir: fixture.instanceDir,
      workspacesFile: fixture.workspacesFile,
      apply: true,
      backupDir: backup,
    });
    assert.equal(applied.ok, true);
    const afterApply = snapshotTree(fixture.instanceDir);

    // writer.lock 拒绝 rollback（且不改文件）。
    writeFileSync(join(fixture.instanceDir, "writer.lock"), "locked\n");
    const lockedRollback = rollbackWorkspaceIdentityMigration({
      backupDir: backup,
      instanceDir: fixture.instanceDir,
    });
    assert.equal(lockedRollback.ok, false);
    assert.equal(lockedRollback.errors[0].code, "writer_lock_present");
    rmSync(join(fixture.instanceDir, "writer.lock"));
    assert.deepEqual(snapshotTree(fixture.instanceDir), afterApply);

    // 备份文件损坏或缺失时先全量校验，拒绝恢复且不写目标。
    const manifest = readJson(join(backup, "manifest.json"));
    const firstPath = manifest.files[0].path;
    const backupFile = join(backup, "files", ...firstPath.split("/"));
    const originalBackupBytes = readFileSync(backupFile);
    writeFileSync(backupFile, Buffer.concat([originalBackupBytes, Buffer.from("corrupt")]));
    const corrupt = rollbackWorkspaceIdentityMigration({ backupDir: backup, instanceDir: fixture.instanceDir });
    assert.equal(corrupt.ok, false);
    assert.equal(corrupt.errors[0].code, "backup_file_corrupt");
    assert.deepEqual(snapshotTree(fixture.instanceDir), afterApply);
    writeFileSync(backupFile, originalBackupBytes);
    rmSync(backupFile);
    const missing = rollbackWorkspaceIdentityMigration({ backupDir: backup, instanceDir: fixture.instanceDir });
    assert.equal(missing.ok, false);
    assert.equal(missing.errors[0].code, "backup_file_missing");
    assert.deepEqual(snapshotTree(fixture.instanceDir), afterApply);
    writeFileSync(backupFile, originalBackupBytes);

    // rollback 逐字节恢复并校验。
    const rollback = rollbackWorkspaceIdentityMigration({ backupDir: backup, instanceDir: fixture.instanceDir });
    assert.equal(rollback.ok, true);
    assert.equal(rollback.verified, true);
    assert.equal(rollback.restoredCount, 7);
    assert.equal(rollback.verifiedCount, 7);
    assert.deepEqual(rollback.drift, []);
    assert.deepEqual(snapshotTree(fixture.instanceDir), fixture.originalSnapshot);
  } finally {
    cleanup(fixture);
  }
});

test("rollback 的实例目录必须与备份清单一致", () => {
  const fixture = makeFixture();
  try {
    const backup = join(fixture.root, "backup");
    const applied = runWorkspaceIdentityMigration({
      instanceDir: fixture.instanceDir,
      workspacesFile: fixture.workspacesFile,
      apply: true,
      backupDir: backup,
    });
    assert.equal(applied.ok, true);
    const wrongInstance = join(fixture.root, "other-instance");
    mkdirSync(wrongInstance);
    const mismatch = rollbackWorkspaceIdentityMigration({ backupDir: backup, instanceDir: wrongInstance });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.errors[0].code, "instance_mismatch");
  } finally {
    cleanup(fixture);
  }
});
