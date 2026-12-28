/**
 * tmp-state.mjs — 系统临时目录里的状态目录夹具（测试专用，不写仓库）。
 *
 * 用法：
 *   import { makeTmpState } from "./helpers/tmp-state.mjs";
 *
 *   const { dir, cleanup } = makeTmpState();
 *   try {
 *     // 把 ledger/state/blob 等测试产物写到 dir 下
 *   } finally {
 *     cleanup(); // 递归删除；幂等，可重复调用
 *   }
 *
 * 语义（冻结）：
 * - dir 由 node:fs.mkdtemp(join(node:os.tmpdir(), prefix)) 创建，必在系统临时目录下。
 * - prefix 只能是 basename（不含 `/`、`\`、NUL），防止误建到仓库或任意路径。
 * - cleanup() 只删除本次创建的目录；重复调用安全。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_PREFIX = "agent-cluster-state-";

function assertPrefix(prefix) {
  if (typeof prefix !== "string" || prefix.length === 0) {
    throw new TypeError("makeTmpState({ prefix }) 的 prefix 必须是非空字符串");
  }
  if (prefix.includes("/") || prefix.includes("\\") || prefix.includes("\0")) {
    throw new TypeError("makeTmpState({ prefix }) 只能是目录名前缀，不能包含路径分隔符");
  }
}

export function makeTmpState({ prefix = DEFAULT_PREFIX } = {}) {
  assertPrefix(prefix);
  const dir = mkdtempSync(join(tmpdir(), prefix));
  let cleaned = false;
  return {
    dir,
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
