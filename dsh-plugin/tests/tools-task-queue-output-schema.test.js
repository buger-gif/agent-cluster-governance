import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { createClusterTools } from "../lib/tools.js";
import { makeEngine, makeRunner, baseRequest, withTempDir } from "./fake-runner.mjs";

function versionAtLeast040(version) {
  const m = /^(\d+)\.(\d+)/.exec(String(version || ""));
  return Boolean(m) && (Number(m[1]) > 0 || Number(m[2]) >= 4);
}

/** 官方校验器只作为可选集成：优先 DSH_040_TOOLS_DIR；本机旧 0.2.x runtime 不采信。 */
async function loadSupportedOfficialValidator() {
  const candidates = [];
  if (process.env.DSH_040_TOOLS_DIR) candidates.push(process.env.DSH_040_TOOLS_DIR);
  const homeTools = join(homedir(), ".dsh/runtime/node_modules/@deepseek-ai/dsh-tools");
  try {
    const pkg = JSON.parse(readFileSync(join(homeTools, "package.json"), "utf8"));
    if (versionAtLeast040(pkg.version)) candidates.push(homeTools);
  } catch { /* 环境没有 DSH runtime：跳过官方校验，结构断言仍执行 */ }
  for (const dir of candidates) {
    try {
      const url = pathToFileURL(join(dir, "lib/types/json-schema.js")).href;
      const mod = await import(url);
      if (typeof mod.validateJsonSchemaValue === "function") return mod.validateJsonSchemaValue;
    } catch { /* try next */ }
  }
  return null;
}

async function startPool(engine, ws, items, objective) {
  const started = await engine.startCampaign(baseRequest({
    objective,
    workspacePath: ws,
    plan: {
      units: items.map((item) => ({ title: item, prompt: item })),
      verify: true, maxFixRounds: 0, topology: "mapReduce", verifyPrompt: "核对证据",
    },
    taskEntry: { config: "batch", mode: "auto", queue: true, items: [...items], doneWhen: "证据可回读", boundary: {} },
  }));
  assert.equal(started.ok, true, JSON.stringify(started.errors));
  return started.campaign;
}

test("工作池 owner 角色映射与 TASK_OUTPUT schema：teamLeader/teamMember/projectOwner", async (t) => {
  const tmp = withTempDir("ac-queue-owner-roles-");
  t.after(() => tmp.cleanup());
  const ws = join(tmp.dir, "ws");
  mkdirSync(ws, { recursive: true });
  const runner = makeRunner();
  runner.tracker = { snapshot: () => ({ usage: { known: true, input: 0, output: 0, cached: 0 } }) };
  const { engine } = makeEngine(join(tmp.dir, "state"), runner);
  t.after(() => { engine.disposed = true; });
  await engine.init();

  const sessionPool = await startPool(engine, ws, ["读取 a"], "session owner");
  const sessionNext = engine.queueNext({ taskId: sessionPool.id, sessionId: "sess-root", workspacePath: ws });
  assert.equal(sessionNext.ok, true, JSON.stringify(sessionNext));
  assert.equal(sessionNext.owner.role, "projectOwner");

  const teamPool = await startPool(engine, ws, ["读取 b"], "team owner");
  const team = engine.teamRoster.hire({
    workspaceId: teamPool.workspace?.id || ws, workspacePath: teamPool.workspace?.path || ws,
    name: "Schema 角色组", charter: "验证 owner 角色", maxWorkers: 2,
    leaderSessionId: "leader-schema-1", sponsorSessionId: "sess-root", at: new Date().toISOString(),
  });
  assert.ok(team && team.id);
  const teamNext = engine.queueNext({ taskId: teamPool.id, sessionId: "leader-schema-1", workspacePath: ws });
  assert.equal(teamNext.ok, true, JSON.stringify(teamNext));
  assert.equal(teamNext.owner.role, "teamLeader");

  runner.teams = {
    memberToLead: new Map([["member-schema-1", "leader-schema-1"]]),
    peek: (lead) => (lead === "leader-schema-1"
      ? { members: [{ subagentId: "member-schema-1", label: "成员", surface: { ok: true }, activity: "running" }] }
      : null),
  };
  const memberPool = await startPool(engine, ws, ["读取 c"], "member owner");
  const memberNext = engine.queueNext({ taskId: memberPool.id, sessionId: "member-schema-1", workspacePath: ws });
  assert.equal(memberNext.ok, true, JSON.stringify(memberNext));
  assert.equal(memberNext.owner.kind, "team-member");
  assert.equal(memberNext.owner.role, "teamMember");
});

test("cluster_task next/complete 回执 owner.role 满足官方 output.schema（无 DSH 依赖的结构回归 + 可选 0.4 校验器）", async (t) => {
  const validate = await loadSupportedOfficialValidator();
  const tmp = withTempDir("ac-queue-output-schema-");
  t.after(() => tmp.cleanup());
  const runner = makeRunner();
  runner.tracker = { snapshot: () => ({ usage: { known: true, input: 0, output: 0, cached: 0 } }) };
  const ws = join(tmp.dir, "ws");
  mkdirSync(ws, { recursive: true });
  const { engine } = makeEngine(join(tmp.dir, "state"), runner);
  t.after(() => { engine.disposed = true; });
  await engine.init();
  const campaign = await startPool(engine, ws, ["读取 a"], "工作池 schema 回归");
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
  const ownerBranch = taskTool.output.schema.properties.owner.oneOf[0];
  assert.ok(ownerBranch.required.includes("role"), "输出 schema 要求 owner.role");
  const exec = { agent: { id: "leader-schema-1", cwd: campaign.workspace?.path || ws } };

  const next = await taskTool.execute({ action: "next", taskId: campaign.id }, exec);
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.owner.role, "teamLeader");
  assert.equal(typeof next.owner.role, "string");
  if (validate) assert.deepEqual(validate(taskTool.output.schema, next), [], "next 回执通过 DSH 官方 output.schema");

  mkdirSync(next.outputDir, { recursive: true });
  const file = join(next.outputDir, "result.txt");
  writeFileSync(file, "ok\n");
  const complete = await taskTool.execute({
    action: "complete", taskId: campaign.id, claimId: next.claimId, result: "delivered",
    summary: "完成", evidence: ["file:result.txt"], changedFiles: [file],
  }, exec);
  assert.equal(complete.ok, true, JSON.stringify(complete));
  assert.equal(complete.owner.role, "teamLeader");
  if (validate) assert.deepEqual(validate(taskTool.output.schema, complete), [], "complete 回执通过 DSH 官方 output.schema");
  if (!validate) t.diagnostic("未找到 DSH 0.4 官方校验器；已执行结构断言（可通过 DSH_040_TOOLS_DIR 指定校验器包）");
});
