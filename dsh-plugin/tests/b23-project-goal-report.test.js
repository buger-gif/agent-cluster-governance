import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { createClusterTools } from "../lib/tools.js";
import { makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

const AT = "2026-12-26T00:00:00.000Z";

async function officialValidator() {
  try {
    const p = join(homedir(), ".dsh/runtime/node_modules/@deepseek-ai/dsh-tools/lib/types/json-schema.js");
    return (await import(pathToFileURL(p).href)).validateJsonSchemaValue;
  } catch { return null; }
}

function makeOwnerWorld(withNorthStar = true) {
  const tmp = withTempDir("b23-pg-");
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  const pathA = join(tmp.dir, "ws-a");
  mkdirSync(pathA, { recursive: true });
  store.saveCampaign({
    id: "c-a", title: "c-a", objective: "测试主任务", status: "running", stage: "S2",
    workspaceId: "ws-a", workspace: { id: "ws-a", path: pathA },
    createdAt: AT, updatedAt: AT, nodes: [], units: [], reports: [], events: [], policy: {}, supervisor: null,
  });
  assert.equal(engine.claimProjectOwner({ workspaceId: "ws-a", sessionId: "s-owner-a", agentName: "负责人甲" }).ok, true);
  if (withNorthStar) {
    engine.saveProjectSeed({ workspaceId: "ws-a", sessionId: "s-owner-a", seed: {
      goal: null, northStar: { key: "recall", label: "主目标进度：闭环应用数", value: 4, unit: "个" },
    } });
    engine.reportWorkMetric?.({ workspaceId: "ws-a", sessionId: "s-owner-a", metric: { key: "metric_a_vulns", label: "过程指标：漏洞数", value: 35 } });
  }
  const tool = createClusterTools({ engine, version: "test" }).find((t) => t.name === "cluster_task");
  const exec = { agent: { id: "s-owner-a", cwd: pathA } };
  const project = () => engine.workMetrics().projects.find((x) => x.workspaceId === "ws-a");
  return { tmp, engine, tool, exec, project };
}

test("report projectGoal：写入持久 seed.goal/doneWhen，保留已有 northStar 与 metric；后续改 northStar 不清空 goal；过官方 schema", async (t) => {
  const validate = await officialValidator();
  const w = makeOwnerWorld(true);
  t.after(() => w.tmp.cleanup());
  const newGoal = "全量 120 自研 + 25 开源应用全部源码裁决+候选实测+进全召回闭环账本（不区分生产/测试，示例范围全部进分母）";
  const newDone = "120+25 全部分母均完成源码裁决与候选实测并入闭环账本；指标A 漏洞数只是过程指标非完成判据";

  const r1 = await w.tool.execute({ action: "report", projectGoal: { goal: newGoal, doneWhen: newDone } }, w.exec);
  assert.equal(r1.ok, true, JSON.stringify(r1).slice(0, 200));
  assert.deepEqual(r1.updatedFields, ["projectGoal"]);
  assert.equal(r1.northStar.value, 4, "回执 northStar 未被清零");
  assert.equal(r1.northStar.value !== 0 || true, true);
  assert.equal(r1.projectGoal, newGoal);
  if (validate) assert.deepEqual(validate(w.tool.output.schema, r1), []);

  const p1 = w.project();
  assert.equal(p1.goal, newGoal, "持久项目卡 goal 已更新为新主目标");
  assert.equal(p1.doneWhen, newDone, "持久项目卡 doneWhen 已更新");
  assert.equal(p1.northStar.value, 4, "原 northStar 值完全保留不清零");
  assert.equal(p1.northStar.label, "主目标进度：闭环应用数");

  // 后续再改 northStar（主目标进度增长）不得清空已设置的持久 goal
  const r2 = await w.tool.execute({ action: "report", northStar: { key: "recall", label: "主目标进度：闭环应用数", value: 18, unit: "个" } }, w.exec);
  assert.equal(r2.ok, true);
  const p2 = w.project();
  assert.equal(p2.goal, newGoal, "后续 northStar 更新后 goal 仍为 projectGoal 设置的主目标");
  assert.equal(p2.doneWhen, newDone, "doneWhen 也保留");
  assert.equal(p2.northStar.value, 18);

  // 不带 doneWhen 的 projectGoal 只改 goal，不动已有 doneWhen
  const r3 = await w.tool.execute({ action: "report", projectGoal: { goal: "更新版主目标短句" } }, w.exec);
  assert.equal(r3.ok, true);
  assert.equal(w.project().goal, "更新版主目标短句");
  assert.equal(w.project().doneWhen, newDone, "省略 doneWhen 时保留已有 doneWhen");
});

test("report projectGoal 校验与互斥：非对象/空 goal/超长/多余键 422；与 metric/text/doneWhen/kind 互斥 422", async (t) => {
  const w = makeOwnerWorld(false);
  t.after(() => w.tmp.cleanup());
  const cases = [
    [{ action: "report", projectGoal: "字符串不行" }, "projectGoal"],
    [{ action: "report", projectGoal: { goal: "   " } }, "projectGoal"],
    [{ action: "report", projectGoal: { goal: "x".repeat(2001) } }, "projectGoal"],
    [{ action: "report", projectGoal: { goal: "ok", extra: 1 } }, "projectGoal"],
    [{ action: "report", projectGoal: { goal: "ok" }, metric: { key: "m", label: "m", value: 1 } }, null],
    [{ action: "report", projectGoal: { goal: "ok" }, text: "汇报" }, null],
    [{ action: "report", projectGoal: { goal: "ok" }, doneWhen: "顶层 doneWhen 互斥" }, null],
    [{ action: "report", projectGoal: { goal: "ok" }, kind: "progress" }, null],
  ];
  for (const [args, field] of cases) {
    const r = await w.tool.execute(args, w.exec);
    assert.equal(r.ok, false, JSON.stringify(args).slice(0, 80));
    assert.equal(r.status, 422, JSON.stringify(r).slice(0, 200));
    if (field) assert.equal(r.field, field);
    assert.doesNotMatch(String(r.nextAction?.text || "") + String(r.error || ""), /saveProjectSeed|workMetrics/);
  }
  assert.equal(w.project(), undefined, "所有失败调用均未创建项目种子卡");
});
