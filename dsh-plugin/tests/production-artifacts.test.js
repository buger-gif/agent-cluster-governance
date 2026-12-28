/**
 * production-artifacts.test.js — 生产入口的 artifact 真实 hash 复核（P1-3）。
 *
 * 背景：engine 只认注入的 `runtimeConfig.artifactHash`；生产 runner 没有 path checker 时
 * manifest 是 `checked:false`，engine 按 unchecked 放行，P1-3 未闭合。本文件的用例锁定
 * `hashWorkspaceArtifact` 的 hash 口径与全部 fail-closed 错误码，以及 `createRuntime`
 * 把它注入 engineConfig 后 `engine.currentArtifactStatus` 的 available/changed 两态。
 *
 * 全部用 tmpdir 真文件，不触碰仓库、不启动插件、不监听端口。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  MAX_ARTIFACT_BYTES,
  RUNTIME_CONFIG_KEYS,
  createRuntime,
  hashWorkspaceArtifact,
  resolveConfig,
} from "../lib/index.js";
import { ArtifactError } from "../lib/artifacts.js";

function withTempDir(prefix = "ac-prod-artifacts-") {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** 断言以指定稳定 code 抛 ArtifactError（422），错误信息非空。 */
async function rejectsCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof ArtifactError, `期望 ArtifactError，实际 ${error}`);
    assert.equal(error.name, "ArtifactError");
    assert.equal(error.status, 422);
    assert.equal(error.code, code, `期望 code=${code}，实际 ${error.code}`);
    assert.ok(String(error.message).length > 0, "错误信息不能为空");
    return true;
  });
}

/** 写一个 artifact 并返回其绝对路径。 */
function writeArtifact(root, relativePath, bytes) {
  const file = path.join(root, relativePath);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, bytes);
  return file;
}

/** 只构造 runtime（假 engine），避免真 init；只用于断言注入的 config。 */
function makeRuntime(dir, deps = {}) {
  return createRuntime({
    ctx: {},
    config: { stateDir: dir },
    deps: { engine: { init: async () => {}, dispose: () => {} }, runner: null, skipSkill: true, logger: () => {}, ...deps },
  });
}

/** 真 engine + 假 runner：用于直接断言 `currentArtifactStatus` 的生产行为。 */
function makeRealEngineRuntime(dir) {
  return createRuntime({
    ctx: {},
    config: { stateDir: dir },
    deps: {
      runner: { start() {}, dispose() {} },
      skipSkill: true,
      logger: () => {},
    },
  });
}

// ---------------------------------------------------------------------------
// 1. hash 口径
// ---------------------------------------------------------------------------

test("hash: 返回文件真实字节的小写裸 sha256", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    const content = Buffer.from("artifact body v1\n", "utf8");
    writeArtifact(dir, "out/u1.md", content);
    const hash = await hashWorkspaceArtifact({ campaign: { workspace: { path: dir } }, artifact: { path: "out/u1.md" } });
    assert.equal(hash, sha256Hex(content));
    assert.match(hash, /^[0-9a-f]{64}$/);
  } finally {
    cleanup();
  }
});

test("hash: 内容变化返回不同 hash（changed 的物理来源）", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    const file = writeArtifact(dir, "out/u1.md", Buffer.from("v1\n", "utf8"));
    const input = { campaign: { workspace: { path: dir } }, artifact: { path: "out/u1.md" } };
    const first = await hashWorkspaceArtifact(input);
    writeFileSync(file, Buffer.from("v2\n", "utf8"));
    const second = await hashWorkspaceArtifact(input);
    assert.notEqual(first, second);
    assert.equal(second, sha256Hex(Buffer.from("v2\n", "utf8")));
  } finally {
    cleanup();
  }
});

test("hash: campaign.workspacePath 兜底（v2 形状）", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    const content = Buffer.from("workspacePath\n", "utf8");
    writeArtifact(dir, "out/u1.md", content);
    const hash = await hashWorkspaceArtifact({ campaign: { workspacePath: dir }, artifact: { path: "out/u1.md" } });
    assert.equal(hash, sha256Hex(content));
  } finally {
    cleanup();
  }
});

test("hash: 空文件也返回稳定 sha256（不因空内容放行）", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    writeArtifact(dir, "out/empty.md", Buffer.alloc(0));
    const hash = await hashWorkspaceArtifact({ campaign: { workspace: { path: dir } }, artifact: { path: "out/empty.md" } });
    assert.equal(hash, sha256Hex(Buffer.alloc(0)));
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. 路径安全：越界一律 path_outside_workspace
// ---------------------------------------------------------------------------

test("path: 绝对路径拒绝（path_outside_workspace）", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    await rejectsCode(
      hashWorkspaceArtifact({ campaign: { workspace: { path: dir } }, artifact: { path: "/etc/passwd" } }),
      "path_outside_workspace",
    );
  } finally {
    cleanup();
  }
});

test("path: `..` 段拒绝（path_outside_workspace）", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    await rejectsCode(
      hashWorkspaceArtifact({ campaign: { workspace: { path: dir } }, artifact: { path: "../outside.md" } }),
      "path_outside_workspace",
    );
  } finally {
    cleanup();
  }
});

test("path: 非字符串路径拒绝（path_invalid）", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    await rejectsCode(
      hashWorkspaceArtifact({ campaign: { workspace: { path: dir } }, artifact: {} }),
      "path_invalid",
    );
  } finally {
    cleanup();
  }
});

test("root: 缺失 workspace 根拒绝（workspace_root_invalid）", async () => {
  await rejectsCode(
    hashWorkspaceArtifact({ campaign: {}, artifact: { path: "out/u1.md" } }),
    "workspace_root_invalid",
  );
});

test("root: 非绝对路径拒绝（workspace_root_invalid）", async () => {
  await rejectsCode(
    hashWorkspaceArtifact({ campaign: { workspace: { path: "relative/dir" } }, artifact: { path: "out/u1.md" } }),
    "workspace_root_invalid",
  );
});

// ---------------------------------------------------------------------------
// 3. 文件系统安全：symlink / missing / 上限
// ---------------------------------------------------------------------------

test("fs: 文件缺失抛 artifact_missing", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    await rejectsCode(
      hashWorkspaceArtifact({ campaign: { workspace: { path: dir } }, artifact: { path: "out/none.md" } }),
      "artifact_missing",
    );
  } finally {
    cleanup();
  }
});

test("fs: 目录不是产物（artifact_not_file）", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    mkdirSync(path.join(dir, "out"), { recursive: true });
    await rejectsCode(
      hashWorkspaceArtifact({ campaign: { workspace: { path: dir } }, artifact: { path: "out" } }),
      "artifact_not_file",
    );
  } finally {
    cleanup();
  }
});

test("fs: 默认拒绝符号链接产物（symlink_denied）", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    writeArtifact(dir, "out/real.md", Buffer.from("real\n", "utf8"));
    symlinkSync(path.join(dir, "out", "real.md"), path.join(dir, "out", "link.md"));
    await rejectsCode(
      hashWorkspaceArtifact({ campaign: { workspace: { path: dir } }, artifact: { path: "out/link.md" } }),
      "symlink_denied",
    );
  } finally {
    cleanup();
  }
});

test("fs: 父目录 symlink 逃逸 realpath 复核（realpath_escape）", async () => {
  const { dir, cleanup } = withTempDir();
  const { dir: outside, cleanup: cleanupOutside } = withTempDir("ac-prod-outside-");
  try {
    writeArtifact(outside, "secret.md", Buffer.from("secret\n", "utf8"));
    // lstat 只看最后一段，父目录是链接时仍会返回普通文件；只有 realpath 能证明越界。
    symlinkSync(outside, path.join(dir, "escape"));
    await rejectsCode(
      hashWorkspaceArtifact({ campaign: { workspace: { path: dir } }, artifact: { path: "escape/secret.md" } }),
      "realpath_escape",
    );
  } finally {
    cleanupOutside();
    cleanup();
  }
});

test("fs: 超过 10MB 上限抛 artifact_too_large（不读进内存）", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    const file = path.join(dir, "out", "big.bin");
    mkdirSync(path.dirname(file), { recursive: true });
    const fd = openSync(file, "w");
    try {
      ftruncateSync(fd, MAX_ARTIFACT_BYTES + 1);
    } finally {
      closeSync(fd);
    }
    await rejectsCode(
      hashWorkspaceArtifact({ campaign: { workspace: { path: dir } }, artifact: { path: "out/big.bin" } }),
      "artifact_too_large",
    );
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. 生产接线：createRuntime 注入 + engine.currentArtifactStatus 两态
// ---------------------------------------------------------------------------

test("wiring: createRuntime 向 engineConfig 注入 artifactHash（不进用户配置校验）", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    const runtime = makeRuntime(dir);
    assert.equal(typeof runtime.config.artifactHash, "function");
    assert.equal(RUNTIME_CONFIG_KEYS.includes("artifactHash"), false, "内部键不得进入用户配置白名单");
    assert.throws(() => resolveConfig({ artifactHash: () => {} }, {}), /未知配置项 artifactHash/);

    const content = Buffer.from("wired\n", "utf8");
    writeArtifact(dir, "out/wired.md", content);
    const hash = await runtime.config.artifactHash({
      campaign: { workspace: { path: dir } },
      artifact: { path: "out/wired.md" },
    });
    assert.equal(hash, sha256Hex(content));
    await runtime.ready;
  } finally {
    cleanup();
  }
});

test("engine: currentArtifactStatus 用注入函数复核 available → changed", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    const content = Buffer.from("verified content\n", "utf8");
    const file = writeArtifact(dir, "out/u1.md", content);
    const runtime = makeRealEngineRuntime(dir);
    const campaign = { id: "c_prod0001", workspace: { path: dir } };
    const artifact = { artifactId: "af_1", path: "out/u1.md", hash: sha256Hex(content), bytes: content.length };

    assert.equal(await runtime.engine.currentArtifactStatus(campaign, artifact), "available");

    writeFileSync(file, Buffer.from("tampered content\n", "utf8"));
    assert.equal(await runtime.engine.currentArtifactStatus(campaign, artifact), "changed");
    await runtime.engine.dispose();
  } finally {
    cleanup();
  }
});

test("engine: currentArtifactStatus 对缺失文件回 missing（不沿用 accepted）", async () => {
  const { dir, cleanup } = withTempDir();
  try {
    const runtime = makeRealEngineRuntime(dir);
    const campaign = { id: "c_prod0002", workspace: { path: dir } };
    const artifact = { artifactId: "af_2", path: "out/gone.md", hash: sha256Hex(Buffer.from("gone\n", "utf8")) };
    assert.equal(await runtime.engine.currentArtifactStatus(campaign, artifact), "missing");
    await runtime.engine.dispose();
  } finally {
    cleanup();
  }
});
