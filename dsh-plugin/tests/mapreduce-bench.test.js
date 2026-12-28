// MapReduce 标准 bench 门禁：渐进披露/提示/提醒/原子领片/安装全部必须通过。
import test from "node:test";
import assert from "node:assert/strict";
import { runMapReduceBench } from "../scripts/bench_mapreduce.mjs";

test("MapReduce 标准 bench 全项通过且得分 100", async () => {
  const result = await runMapReduceBench();
  assert.equal(result.ok, true, JSON.stringify(result.cases.filter((c) => !c.ok)));
  assert.equal(result.score, 100);
});
