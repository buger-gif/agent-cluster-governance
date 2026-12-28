/**
 * workspace.mjs — 临时工作区夹具（测试专用，用于 artifact/workspace 路径安全测试）。
 *
 * 用法：
 *   import { makeWorkspace } from "./helpers/workspace.mjs";
 *
 *   const ws = makeWorkspace({ files: { "docs/a.md": "hello" } });
 *   ws.root;                       // 已 realpath 的临时根目录（macOS 下 /var → /private/var）
 *   ws.write("nested/b.md", "x");  // 自动建父目录；返回绝对路径
 *   ws.read("docs/a.md");          // utf8 文本
 *   ws.exists("docs/a.md");        // boolean
 *   ws.abs("docs/a.md");           // 根内绝对路径；越界直接抛错
 *   ws.symlink("link.md", "/etc/hosts"); // 在根内造符号链接；target 原样交给 fs.symlink
 *   ws.cleanup();                  // 递归删除临时根；幂等
 *
 * 语义（冻结）：
 * - 所有相对路径参数必须是工作区内的相对路径：拒绝绝对路径、盘符、反斜杠、
 *   NUL、任何 `..` 段；`abs()` 还会复核解析结果仍在 root 内。
 * - `symlink(rel, target)` 的 target 不受工作区限制：故意允许指向根外，
 *   供 artifact 测试构造“符号链接逃逸/仍指向根内”两类用例。
 * - root 是 realpath 后的目录，方便与 node:fs.realpath 的结果直接比较。
 * - cleanup() 只删除本次创建的目录；重复调用安全。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, normalize, relative, resolve, sep } from "node:path";

const DEFAULT_PREFIX = "agent-cluster-workspace-";

function safeRelative(rel, label = "path") {
  if (typeof rel !== "string" || rel.length === 0) {
    throw new TypeError(`workspace.${label} 必须是工作区内的非空相对路径`);
  }
  if (rel.includes("\0")) throw new TypeError(`workspace.${label} 不能包含 NUL`);
  if (isAbsolute(rel) || /^[A-Za-z]:[\\/]/.test(rel)) {
    throw new Error(`workspace.${label} 不能是绝对路径：${rel}`);
  }
  if (rel.includes("\\")) throw new Error(`workspace.${label} 不能包含反斜杠：${rel}`);
  if (rel.split("/").some((segment) => segment === "..")) {
    throw new Error(`workspace.${label} 不能包含 .. 段：${rel}`);
  }
  const normalized = normalize(rel);
  if (normalized === "." || normalized === ".." || normalized.startsWith(`..${sep}`)) {
    throw new Error(`workspace.${label} 越出工作区：${rel}`);
  }
  return normalized;
}

function assertPrefix(prefix) {
  if (typeof prefix !== "string" || prefix.length === 0) {
    throw new TypeError("makeWorkspace({ prefix }) 的 prefix 必须是非空字符串");
  }
  if (prefix.includes("/") || prefix.includes("\\") || prefix.includes("\0")) {
    throw new TypeError("makeWorkspace({ prefix }) 只能是目录名前缀，不能包含路径分隔符");
  }
}

export function makeWorkspace({ files = {}, prefix = DEFAULT_PREFIX } = {}) {
  assertPrefix(prefix);
  const root = realpathSync(mkdtempSync(`${tmpdir()}/${prefix}`));
  let cleaned = false;

  function abs(rel) {
    const normalized = safeRelative(rel);
    const target = resolve(root, normalized);
    const check = relative(root, target);
    if (check === "" || check === ".." || check.startsWith(`..${sep}`) || isAbsolute(check)) {
      throw new Error(`workspace 路径越出根目录：${rel}`);
    }
    return target;
  }

  function write(rel, content) {
    const target = abs(rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
    return target;
  }

  const api = {
    root,
    abs,
    write,
    read(rel) {
      return readFileSync(abs(rel), "utf8");
    },
    exists(rel) {
      return existsSync(abs(rel));
    },
    symlink(rel, target) {
      if (typeof target !== "string" || target.length === 0 || target.includes("\0")) {
        throw new TypeError("workspace.symlink(rel, target) 的 target 必须是非空字符串");
      }
      const linkPath = abs(rel);
      mkdirSync(dirname(linkPath), { recursive: true });
      symlinkSync(target, linkPath, "file");
      return linkPath;
    },
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      rmSync(root, { recursive: true, force: true });
    },
  };

  const entries = Array.isArray(files)
    ? files.map((entry) => [entry?.path, entry?.content])
    : Object.entries(files || {});
  for (const [rel, content] of entries) write(rel, content);

  return api;
}
