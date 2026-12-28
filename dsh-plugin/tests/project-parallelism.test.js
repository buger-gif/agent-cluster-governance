/**
 * project-parallelism.test.js — 项目默认并行度限额（默认 5）的纯校验、持久化与幂等契约。
 * 引擎准入/权限与面板路由在其余专项测试；本文件不需要宿主/网络。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PROJECT_PARALLEL_LIMIT,
  PROJECT_PARALLELISM_FILE,
  PROJECT_PARALLELISM_VERSION,
  PROJECT_PARALLELISM_WORKSPACE_ID_MAX,
  applyProjectParallelismLimit,
  emptyProjectParallelismTable,
  loadProjectParallelism,
  looksLikeFilesystemPath,
  normalizeProjectParallelismValue,
  normalizeProjectParallelismWorkspaceId,
  projectParallelismEntryFor,
  saveProjectParallelism,
  validateProjectParallelLimit,
} from "../lib/project-parallelism.js";

function tempDir(t, prefix = "ac-parallelism-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const AT = "2026-12-22T20:00:00.000Z";

test("默认并行度 5、稳定 workspaceId 与 limit 校验边界", () => {
  assert.equal(DEFAULT_PROJECT_PARALLEL_LIMIT, 5);
  assert.equal(PROJECT_PARALLELISM_VERSION, 1);
  assert.equal(PROJECT_PARALLELISM_FILE, "project-parallelism.json");

  assert.equal(normalizeProjectParallelismWorkspaceId("  ws-native-1  "), "ws-native-1");
  assert.equal(normalizeProjectParallelismWorkspaceId("x"), "x");
  assert.equal(normalizeProjectParallelismWorkspaceId("a".repeat(PROJECT_PARALLELISM_WORKSPACE_ID_MAX)).length, PROJECT_PARALLELISM_WORKSPACE_ID_MAX);
  for (const bad of ["", "   ", "a".repeat(PROJECT_PARALLELISM_WORKSPACE_ID_MAX + 1), "/tmp/proj", "~/proj", "C:\\proj",
    "a\\b", "__proto__", "constructor", "prototype", "ws\n1", null, 5, ["ws"]]) {
    assert.equal(normalizeProjectParallelismWorkspaceId(bad), null, JSON.stringify(bad));
  }
  assert.equal(looksLikeFilesystemPath("/tmp/a"), true);
  assert.equal(looksLikeFilesystemPath("~/a"), true);
  assert.equal(looksLikeFilesystemPath("a/b"), false);
  assert.equal(looksLikeFilesystemPath(""), false);

  assert.deepEqual(validateProjectParallelLimit(1), { ok: true, limit: 1 });
  assert.deepEqual(validateProjectParallelLimit(64), { ok: true, limit: 64 });
  assert.deepEqual(validateProjectParallelLimit(Number.MAX_SAFE_INTEGER), { ok: true, limit: Number.MAX_SAFE_INTEGER });
  for (const bad of [0, -1, 1.5, NaN, Infinity, "5", null, undefined, Number.MAX_SAFE_INTEGER + 1, Number.MAX_VALUE]) {
    assert.equal(validateProjectParallelLimit(bad).ok, false, JSON.stringify(bad));
  }
});

test("缺省/显式保存默认 5/多项目回读与 0600 原子写；不写临时文件残留", (t) => {
  const dir = tempDir(t);
  const initial = loadProjectParallelism(dir);
  assert.equal(initial.ok, true);
  assert.equal(initial.exists, false);
  assert.deepEqual(initial.table, emptyProjectParallelismTable());
  assert.deepEqual(normalizeProjectParallelismValue(initial.table).value.projects, {});

  const first = applyProjectParallelismLimit(initial.table, { workspaceId: "ws-a", limit: 5, at: AT, by: "human:owner" });
  assert.equal(first.ok, true);
  assert.equal(first.changed, true, "显式配置默认值也要写条目（记为按项目配置）");
  assert.equal(first.previousLimit, 5);
  assert.equal(first.previousConfigured, false);
  assert.deepEqual(first.entry, { limit: 5, updatedAt: AT, updatedBy: "human:owner" });

  const second = applyProjectParallelismLimit(first.table, { workspaceId: "ws-b", limit: 3, at: AT, by: "human:owner" });
  assert.equal(second.ok, true);
  const file = saveProjectParallelism(dir, second.table);
  assert.equal(file, join(dir, PROJECT_PARALLELISM_FILE));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir), [PROJECT_PARALLELISM_FILE], "原子写不留下 tmp 文件");

  const loaded = loadProjectParallelism(dir);
  assert.equal(loaded.ok, true);
  assert.equal(loaded.exists, true);
  assert.equal(loaded.table.projects["ws-a"].limit, 5);
  assert.equal(loaded.table.projects["ws-b"].limit, 3);
  assert.deepEqual(Object.keys(loaded.table.projects), ["ws-a", "ws-b"], "保存后项目键固定按字母序");

  const raw = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(raw.version, 1);
  assert.deepEqual(Object.keys(raw.projects), ["ws-a", "ws-b"]);
  const entry = projectParallelismEntryFor(loaded.table, "ws-b");
  assert.deepEqual(entry, { limit: 3, updatedAt: AT, updatedBy: "human:owner" });
  assert.equal(projectParallelismEntryFor(loaded.table, "ws-none"), null);
});

test("applyProjectParallelismLimit：同值幂等 changed:false，保留原 updatedAt/updatedBy；改值写新表", () => {
  const table = emptyProjectParallelismTable();
  const one = applyProjectParallelismLimit(table, { workspaceId: "ws-a", limit: 7, at: AT, by: "human:a" });
  assert.equal(one.changed, true);
  const same = applyProjectParallelismLimit(one.table, {
    workspaceId: "ws-a", limit: 7, at: "2026-12-22T21:00:00.000Z", by: "human:b",
  });
  assert.equal(same.ok, true);
  assert.equal(same.changed, false);
  assert.deepEqual(same.entry, { limit: 7, updatedAt: AT, updatedBy: "human:a" });
  assert.equal(same.previousLimit, 7);
  assert.equal(same.previousConfigured, true);

  const changed = applyProjectParallelismLimit(one.table, { workspaceId: "ws-a", limit: 9, at: AT, by: null });
  assert.equal(changed.changed, true);
  assert.deepEqual(changed.entry, { limit: 9, updatedAt: AT, updatedBy: null });
  assert.equal(changed.previousLimit, 7);
  assert.equal(changed.previousConfigured, true);

  // 非法入参一律不产生新表。
  assert.equal(applyProjectParallelismLimit(one.table, { workspaceId: "/tmp/a", limit: 6, at: AT }).ok, false);
  assert.equal(applyProjectParallelismLimit(one.table, { workspaceId: "ws-a", limit: 0, at: AT }).ok, false);
  assert.equal(applyProjectParallelismLimit(one.table, { workspaceId: "ws-a", limit: 6, at: "not-a-time" }).ok, false);
  assert.equal(applyProjectParallelismLimit({ version: 2, projects: {} }, { workspaceId: "ws-a", limit: 6, at: AT }).ok, false);
});

test("坏文件/空文件/坏 JSON/schema 不符严格判损坏：不抛、不删改原文件", (t) => {
  const dir = tempDir(t);
  const file = join(dir, PROJECT_PARALLELISM_FILE);
  const cases = [
    ["空文件", ""],
    ["坏 JSON", "{not json"],
    ["版本不符", JSON.stringify({ version: 2, projects: {} })],
    ["未知顶层字段", JSON.stringify({ version: 1, projects: {}, extra: true })],
    ["projects 非对象", JSON.stringify({ version: 1, projects: [] })],
    ["路径键", JSON.stringify({ version: 1, projects: { "/tmp/foo": { limit: 5, updatedAt: AT, updatedBy: null } } })],
    ["危险键", '{"version":1,"projects":{"__proto__":{"limit":5,"updatedAt":null,"updatedBy":null}}}'],
    ["条目未知字段", JSON.stringify({ version: 1, projects: { "ws-a": { limit: 5, updatedAt: AT, updatedBy: null, extra: 1 } } })],
    ["坏 limit", JSON.stringify({ version: 1, projects: { "ws-a": { limit: 0, updatedAt: AT, updatedBy: null } } })],
    ["坏 updatedAt", JSON.stringify({ version: 1, projects: { "ws-a": { limit: 5, updatedAt: "nope", updatedBy: null } } })],
  ];
  for (const [label, text] of cases) {
    writeFileSync(file, text);
    const loaded = loadProjectParallelism(dir);
    assert.equal(loaded.ok, false, label);
    assert.equal(loaded.exists, true, label);
    assert.equal(typeof loaded.error, "string", label);
    assert.equal(readFileSync(file, "utf8"), text, `${label} 不修改损坏文件`);
    assert.equal(existsSync(file), true, `${label} 不删除损坏文件`);
  }
  // 非对象根/空对象版本。
  writeFileSync(file, JSON.stringify([]));
  assert.equal(loadProjectParallelism(dir).ok, false);
  writeFileSync(file, JSON.stringify({ version: 1, projects: { "ws-a": { limit: 5, updatedAt: null, updatedBy: null } } }));
  assert.equal(loadProjectParallelism(dir).ok, true, "updatedAt/updatedBy 为 null 合法");
});

test("saveProjectParallelism 拒绝非法表，失败不覆盖既有文件也不留 tmp", (t) => {
  const dir = tempDir(t);
  assert.throws(() => saveProjectParallelism(dir, { version: 999, projects: {} }));
  assert.equal(existsSync(join(dir, PROJECT_PARALLELISM_FILE)), false);
  assert.deepEqual(readdirSync(dir), []);
  // 目录位置被文件占用导致写失败：抛出错误，清理 tmp。
  const blocked = join(tempDir(t), "not-a-dir");
  writeFileSync(blocked, "x");
  assert.throws(() => saveProjectParallelism(blocked, emptyProjectParallelismTable()));
  assert.equal(existsSync(join(blocked, PROJECT_PARALLELISM_FILE)), false);
});
