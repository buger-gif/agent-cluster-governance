import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { createClusterTools } from "../lib/tools.js";
import { makeEngine, makeRunner, baseRequest, withTempDir } from "./fake-runner.mjs";

async function loadOfficialValidator() {
  const p = join(homedir(), ".dsh/runtime/node_modules/@deepseek-ai/dsh-tools/lib/types/json-schema.js");
  try { return (await import(pathToFileURL(p).href)).validateJsonSchemaValue; } catch { return null; }
}

test("cluster_task next/complete 回执通过 DSH 官方 output.schema（owner.role 必填）", async (t) => {
  const validate = await loadOfficialValidator();
  assert.ok(validate, "官方 validateJsonSchemaValue 可加载");
  const tmp = withTempDir("ac-queue-output-schema-");
  t.after(() => tmp.cleanup());
  const runner = makeRunner();
  runner.tracker = { snapshot: () => ({ usage: { known: true, input: 0, output: 0, cached: 0 } }) };
  const ws = join(tmp.dir, "ws");
  mkdirSync(ws, { recursive: true });
  const { engine } = makeEngine(join(tmp.dir, "state"), runner);
  t.after(() => { engine.disposed = true; });
  await engine.init();
  const started = await engine.startCampaign(baseRequest({
    objective: "工作池 schema 回归",
    workspacePath: ws,
    plan: {
      units: [{ title: "读取 a", prompt: "读取 a" }],
      verify: true, maxFixRounds: 0, topology: "mapReduce", verifyPrompt: "核对证据",
    },
    taskEntry: { config: "batch", mode: "auto", queue: true, items: ["读取 a"], doneWhen: "证据可回读", boundary: {} },
  }));
  assert.equal(started.ok, true, JSON.stringify(started.errors));
  const campaign = started.campaign;
  const team = engine.teamRoster.hire({
    workspaceId: campaign.workspace?.id || ws,
    workspacePath: campaign.workspace?.path || ws,
    name: "Schema 校验组", charter: "验证工作池回执契约", maxWorkers: 1,
    leaderSessionId: "leader-schema-1", sponsorSessionId: "sess-root", at: new Date().toISOString(),
  });
  assert.ok(team && team.id, "团队已创建");
  const tools = createClusterTools({ engine, version: "test", withPublicTeam: true });
  const taskTool = tools.find((item) => item.name === "cluster_task");
  assert.ok(taskTool, "cluster_task 已注册");
  const exec = { agent: { id: "leader-schema-1", cwd: campaign.workspace?.path || ws } };

  const next = await taskTool.execute({ action: "next", taskId: campaign.id }, exec);
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(typeof next.owner?.role, "string", "next 回执 owner 必须带 role");
  assert.deepEqual(validate(taskTool.output.schema, next), [], "next 回执通过 DSH 官方 output.schema");

  mkdirSync(next.outputDir, { recursive: true });
  const file = join(next.outputDir, "result.txt");
  writeFileSync(file, "ok\n");
  const complete = await taskTool.execute({
    action: "complete", taskId: campaign.id, claimId: next.claimId, result: "delivered",
    summary: "完成", evidence: ["file:result.txt"], changedFiles: [file],
  }, exec);
  assert.equal(complete.ok, true, JSON.stringify(complete));
  assert.equal(typeof complete.owner?.role, "string", "complete 回执 owner 必须带 role");
  assert.deepEqual(validate(taskTool.output.schema, complete), [], "complete 回执通过 DSH 官方 output.schema");
});
