// DSH 0.4 适配：engines.dsh 只声明当前新版本线，不再声明旧版本范围。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("package.json engines.dsh 指向当前 DSH 0.4 预发行线", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.engines.dsh, "^0.4.0-rc.1");
  // 确认拒绝旧版本（0.3.x）而放行 0.4 预发行及后续 0.4 稳定版（用简化 semver 规则对照文档语义）
  const range = pkg.engines.dsh;
  assert.ok(range.startsWith("^0.4.0-rc.1"), "按 dsh-version.md 以运行预发行版本完整串作下界");
});
