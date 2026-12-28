/**
 * ui-hidden.test.js — W59 面板事业群隐藏表（软删除）的持久化单元测试。
 * 只验证 lib/ui-hidden.js：键归一、读容错、原子写与权限；不涉及 DSH 工作区。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  UI_HIDDEN_FILE,
  UI_HIDDEN_VERSION,
  UNASSIGNED_WORKSPACE_KEY,
  emptyUiHidden,
  loadUiHidden,
  normalizeHiddenProjectId,
  normalizeHiddenWorkspaceKey,
  normalizeUiHidden,
  saveUiHidden,
} from "../lib/ui-hidden.js";

function withDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "ac-ui-hidden-"));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("normalizeHiddenWorkspaceKey: 路径原串去首尾空白后保留；哨兵 __unassigned__ 合法", () => {
  assert.equal(UNASSIGNED_WORKSPACE_KEY, "__unassigned__");
  assert.equal(normalizeHiddenWorkspaceKey("/Users/x/proj/a"), "/Users/x/proj/a");
  assert.equal(normalizeHiddenWorkspaceKey("  /tmp/demo  "), "/tmp/demo");
  assert.equal(normalizeHiddenWorkspaceKey("C:\\work\\repo"), "C:\\work\\repo", "仅去首尾空白，不改写路径形态");
  assert.equal(normalizeHiddenWorkspaceKey("__unassigned__"), "__unassigned__");
  assert.equal(normalizeHiddenWorkspaceKey("/" + "a".repeat(1023)).length, 1024);
});

test("normalizeHiddenWorkspaceKey: 非字符串/空串/控制字符/超长/原型污染键一律拒绝", () => {
  for (const bad of [
    null, undefined, 0, 1, true, {}, [], () => {},
    "", "   ", "\n\t",
    "a\nb", "a\tb", "a\u0000b", "a\u007fb",
    "/" + "a".repeat(1024),
    "__proto__", "constructor", "prototype", "toString", "hasOwnProperty",
  ]) {
    assert.equal(normalizeHiddenWorkspaceKey(bad), null, "应拒绝：" + JSON.stringify(bad));
  }
});

test("normalizeUiHidden: 任意坏输入归一为空表；坏键与坏条目丢弃，好条目字段收口", () => {
  assert.deepEqual(normalizeUiHidden(null), emptyUiHidden());
  assert.deepEqual(normalizeUiHidden([]), emptyUiHidden());
  assert.deepEqual(normalizeUiHidden({ hidden: [] }), emptyUiHidden());
  assert.deepEqual(normalizeUiHidden({ hidden: "x" }), emptyUiHidden());
  const table = normalizeUiHidden({
    version: 99,
    hidden: {
      "/tmp/a": { hiddenAt: "2026-12-16T00:00:00.000Z", by: "human:owner", note: "冒烟残留" },
      "  /tmp/b  ": { hiddenAt: 123, by: 7, note: "x".repeat(500) },
      "__proto__": { hiddenAt: "2026-12-16T00:00:00.000Z" },
      "bad\nkey": {},
      "": {},
    },
  });
  assert.equal(table.version, UI_HIDDEN_VERSION);
  assert.deepEqual(Object.keys(table.hidden).sort(), ["/tmp/a", "/tmp/b"]);
  assert.deepEqual(table.hidden["/tmp/a"], { hiddenAt: "2026-12-16T00:00:00.000Z", by: "human:owner", note: "冒烟残留" });
  assert.deepEqual(table.hidden["/tmp/b"], { hiddenAt: null, by: null, note: "x".repeat(300) });
  assert.equal(Object.getPrototypeOf(table.hidden), Object.prototype, "不得把 __proto__ 写进原型");
  assert.equal({}.polluted, undefined);
});

test("loadUiHidden: 目录/文件不存在返回空表 corrupt:false；坏 JSON/非对象 JSON 返回空表 corrupt:true 且不删文件", () => {
  withDir((dir) => {
    const missingDir = loadUiHidden(join(dir, "nope"));
    assert.deepEqual(missingDir.hidden, {});
    assert.equal(missingDir.corrupt, false);
    assert.equal(loadUiHidden(null).corrupt, false);
    assert.equal(loadUiHidden("").corrupt, false);

    const empty = loadUiHidden(dir);
    assert.deepEqual(empty, { version: UI_HIDDEN_VERSION, hidden: {}, hiddenProjects: {}, corrupt: false });

    const file = join(dir, UI_HIDDEN_FILE);
    writeFileSync(file, "{not json");
    const broken = loadUiHidden(dir);
    assert.equal(broken.corrupt, true);
    assert.deepEqual(broken.hidden, {});
    assert.equal(existsSync(file), true, "读路径不得静默删掉损坏文件");
    assert.equal(readFileSync(file, "utf8"), "{not json", "读路径不得改写文件");

    writeFileSync(file, "[1,2,3]");
    assert.equal(loadUiHidden(dir).corrupt, true);
    writeFileSync(file, "null");
    assert.equal(loadUiHidden(dir).corrupt, true);
    writeFileSync(file, JSON.stringify({ hidden: { "/tmp/a": { hiddenAt: "2026-12-16T00:00:00.000Z" } } }));
    const ok = loadUiHidden(dir);
    assert.equal(ok.corrupt, false);
    assert.deepEqual(ok.hidden, { "/tmp/a": { hiddenAt: "2026-12-16T00:00:00.000Z", by: null, note: "" } });
  });
});

test("saveUiHidden: 原子写 ui-hidden.json（0600、无临时残留、可往返）；无目录时抛错不伪造成功", () => {
  withDir((dir) => {
    assert.throws(() => saveUiHidden(null, emptyUiHidden()), /state_dir_unavailable/);
    const target = join(dir, "nested", "state");
    const file = saveUiHidden(target, {
      version: 1,
      hidden: { "/tmp/keep": { hiddenAt: "2026-12-16T01:02:03.000Z", by: "human:owner", note: "n" }, "bad\n": { hiddenAt: "x" } },
    });
    assert.equal(file, join(target, UI_HIDDEN_FILE));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(target), [UI_HIDDEN_FILE], "不应残留 .tmp 文件");
    const raw = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(raw.version, 1);
    assert.deepEqual(raw.hidden, { "/tmp/keep": { hiddenAt: "2026-12-16T01:02:03.000Z", by: "human:owner", note: "n" } });
    const loaded = loadUiHidden(target);
    assert.equal(loaded.corrupt, false);
    assert.deepEqual(loaded.hidden, raw.hidden);

    // 覆盖写：删除一个键后再次保存，旧内容不应残留。
    saveUiHidden(target, { hidden: {} });
    assert.deepEqual(loadUiHidden(target).hidden, {});
    assert.deepEqual(readdirSync(target), [UI_HIDDEN_FILE]);
  });
});

test("hiddenProjects: 只接受 project: 键；字段有界；缺 hidden 不丢项目表；保存可往返", () => {
  assert.equal(normalizeHiddenProjectId("project:/tmp/proj-a"), "project:/tmp/proj-a");
  assert.equal(normalizeHiddenProjectId("  project:ws-1  "), "project:ws-1");
  for (const bad of [null, 42, "", "   ", "project:", "project:   ", "ws-1", "__proto__", "project:bad\nkey", "project:" + "x".repeat(1100)]) {
    assert.equal(normalizeHiddenProjectId(bad), null);
  }
  const table = normalizeUiHidden({
    hidden: { "/tmp/legacy": { hiddenAt: "2026-12-16T00:00:00.000Z" } },
    hiddenProjects: {
      "project:ws-a": {
        hiddenAt: " 2026-12-16T01:00:00.000Z ",
        by: " human:owner ",
        name: " 试点项目 ",
        note: "n".repeat(400),
      },
      "project:ws-b": { hiddenAt: 123, by: 7, name: 5, note: ["x"] },
      "project:ws-c": null,
      "project:": { hiddenAt: "x" },
      "project:bad\u0001key": { hiddenAt: "x" },
      "ws-no-prefix": { hiddenAt: "x" },
      "__proto__": { hiddenAt: "x" },
      "  project:ws-trim  ": { hiddenAt: "2026-12-16T02:00:00.000Z", name: "去空白" },
    },
  });
  assert.deepEqual(Object.keys(table.hidden), ["/tmp/legacy"], "两表独立，不互替删");
  assert.deepEqual(Object.keys(table.hiddenProjects), ["project:ws-a", "project:ws-b", "project:ws-c", "project:ws-trim"]);
  assert.equal(table.hiddenProjects["project:ws-a"].name, "试点项目");
  assert.equal(table.hiddenProjects["project:ws-a"].by, "human:owner");
  assert.equal(table.hiddenProjects["project:ws-a"].note.length, 300);
  assert.deepEqual(table.hiddenProjects["project:ws-b"], { hiddenAt: null, by: null, name: "", note: "" });
  assert.deepEqual(table.hiddenProjects["project:ws-c"], { hiddenAt: null, by: null, name: "", note: "" });
  assert.equal(table.hiddenProjects["project:ws-trim"].name, "去空白");
  assert.equal(Object.getPrototypeOf(table.hiddenProjects), Object.prototype);
  assert.equal({}.polluted, undefined);

  const onlyProjects = normalizeUiHidden({ hiddenProjects: { "project:ws-a": { name: "仅项目表" } } });
  assert.deepEqual(onlyProjects.hidden, {});
  assert.equal(onlyProjects.hiddenProjects["project:ws-a"].name, "仅项目表", "缺 hidden 不得吞掉 hiddenProjects");
  withDir((dir) => {
    saveUiHidden(dir, table);
    const loaded = loadUiHidden(dir);
    assert.equal(loaded.corrupt, false);
    assert.deepEqual(loaded.hiddenProjects, table.hiddenProjects);
    assert.deepEqual(loaded.hidden, table.hidden);
  });
});
