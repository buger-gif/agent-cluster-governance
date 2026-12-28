// 回归：复杂度棘轮与文档死链检查必须真正接入提交前门禁（在单测前阻断），防「脚本存在但未接线」退化。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("gate.sh 接入复杂度棘轮与文档死链检查，且在单元测试之前执行", () => {
  const gate = readFileSync(new URL("../scripts/gate.sh", import.meta.url), "utf8");
  const testsAt = gate.indexOf("tests/*.test.js");
  assert.ok(testsAt > 0, "gate.sh 必须运行单元测试");
  for (const script of ["check_skill_hygiene.js", "check_complexity.mjs", "check_docs_links.mjs", "build_client.js --check", "check_manifest.js"]) {
    const at = gate.indexOf(script);
    assert.ok(at > 0, `gate.sh 必须包含 ${script}`);
    if (script !== "check_manifest.js") {
      assert.ok(at < testsAt, `gate.sh 中 ${script} 必须在单测之前执行（阻断式）`);
    }
  }
  assert.match(gate, /set -euo pipefail/);
});
