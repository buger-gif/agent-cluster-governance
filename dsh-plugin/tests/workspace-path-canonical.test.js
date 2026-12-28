import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskPathMatches, taskMatchesWorkspace } from "../lib/tools-task-helpers.js";

test("工作区路径比较走 canonical：symlink 别名与 canonical 根视为同一工作区", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cluster-ws-canon-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const real = join(dir, "real");
  const alias = join(dir, "alias");
  mkdirSync(join(real, "sub"), { recursive: true });
  symlinkSync(real, alias);

  assert.equal(taskPathMatches(alias, real), true);
  assert.equal(taskPathMatches(join(alias, "sub", "not-yet.txt"), join(real, "sub", "not-yet.txt")), true);
  assert.equal(taskPathMatches(real, join(dir, "other")), false);
  assert.equal(taskMatchesWorkspace([{ workspace: { path: alias } }], { path: real, ids: new Set() }), true);
  assert.equal(taskPathMatches(real, null), false);
  assert.equal(realpathSync(alias), realpathSync(real));
});
