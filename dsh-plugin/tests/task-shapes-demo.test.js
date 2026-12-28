// 极简构型 demo 门禁：single / batch(items)+MapReduce / teamId / watch / gated / plan 全部真实模块通过。
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("极简构型 demo 六构型全部通过", () => {
  const script = fileURLToPath(new URL("../scripts/demo_task_shapes.mjs", import.meta.url));
  const out = execFileSync(process.execPath, [script], { encoding: "utf8", timeout: 30000 });
  assert.match(out, /Task-shape demo: PASS \(7\/7\)/);
});
