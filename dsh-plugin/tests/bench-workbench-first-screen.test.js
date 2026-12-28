import { test } from "node:test";
import assert from "node:assert/strict";
import { selfTest, parseArgs, compareToBaseline, runBench } from "../scripts/bench-workbench-first-screen.mjs";

test("0045 bench-workbench-first-screen：离线自检（契约/计数/对比/凭据不外泄）", async () => {
  const outcome = await selfTest();
  assert.equal(outcome.projectCount, 1);
  assert.throws(() => parseArgs(["--base", "http://127.0.0.1:1/p"]), /缺少 --token-file/);
  assert.throws(() => parseArgs(["--base", "http://127.0.0.1:1/p", "--mode", "seat", "--token-file", "/tmp/t", "--requests", "0"]), /requests/);
  await assert.rejects(() => runBench({ base: "http://example.com/p", mode: "workbench", token: "x", fetchImpl: async () => null }), /只允许回环/);
  const compare = compareToBaseline({ bytes: { median: 50 }, latencyMs: { median: 2 }, mode: "workbench", projectCount: 1 }, Buffer.from("0123456789"));
  assert.equal(compare.baseline.kind, "raw-payload");
  assert.equal(compare.bytes.delta, 40);
});
