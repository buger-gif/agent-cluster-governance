import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ARCHIVE_FILE,
  emptySupervisorArchive,
  loadSupervisorArchive,
  normalizeSupervisorArchive,
  normalizeSupervisorArchiveKey,
  saveSupervisorArchive,
} from "../lib/supervisor-archive.js";

test("supervisor archive: key 只认 s:/a:/__unbound__，其他 fail-closed", () => {
  assert.equal(normalizeSupervisorArchiveKey("__unbound__"), "__unbound__");
  assert.equal(normalizeSupervisorArchiveKey("s:session-abc"), "s:session-abc");
  assert.equal(normalizeSupervisorArchiveKey("a:lead"), "a:lead");
  assert.equal(normalizeSupervisorArchiveKey(""), null);
  assert.equal(normalizeSupervisorArchiveKey("session-abc"), null);
  assert.equal(normalizeSupervisorArchiveKey("x:session-abc"), null);
  assert.equal(normalizeSupervisorArchiveKey("s:" + "x".repeat(221)), null);
});

test("supervisor archive: 坏条目静默丢弃，坏 JSON 只读降级为 corrupt 空表", () => {
  const normalized = normalizeSupervisorArchive({
    version: 1,
    archived: {
      "s:session-a": { archivedAt: "2026-12-15T00:00:00.000Z", by: "human", note: " 收起来 " },
      "bad-key": { archivedAt: "x" },
      "a:lead": null,
    },
  });
  assert.deepEqual(Object.keys(normalized.archived), ["s:session-a", "a:lead"]);
  assert.equal(normalized.archived["s:session-a"].note, "收起来");

  const dir = mkdtempSync(join(tmpdir(), "ac-archive-"));
  try {
    writeFileSync(join(dir, ARCHIVE_FILE), "{not json", "utf8");
    const broken = loadSupervisorArchive(dir);
    assert.equal(broken.corrupt, true);
    assert.deepEqual(broken.archived, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("supervisor archive: 原子写读回一致，取消归档后文件为空", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-archive-"));
  try {
    const next = emptySupervisorArchive();
    next.archived["s:session-a"] = { archivedAt: "2026-12-15T00:00:00.000Z", by: "human", note: "" };
    saveSupervisorArchive(dir, next);
    const loaded = loadSupervisorArchive(dir);
    assert.equal(loaded.corrupt, false);
    assert.deepEqual(loaded.archived["s:session-a"], next.archived["s:session-a"]);
    const raw = JSON.parse(readFileSync(join(dir, ARCHIVE_FILE), "utf8"));
    assert.equal(raw.version, 1);

    saveSupervisorArchive(dir, emptySupervisorArchive());
    const empty = loadSupervisorArchive(dir);
    assert.deepEqual(empty.archived, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
