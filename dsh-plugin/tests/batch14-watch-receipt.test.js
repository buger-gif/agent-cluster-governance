// 2026-12-25 用户拍板立即修：completed 待收口中间态原文不再紧挨 steer 推 sponsor（防与 4 秒后的正式终态回执重复唤醒），at 一次性定时尾注歧义修正。
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { createTeamReportTools } from "../lib/team-report.js";
import { makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

const AT = "2026-12-25T14:10:00.000Z";

async function officialValidator() {
  try {
    const p = join(homedir(), ".dsh/runtime/node_modules/@deepseek-ai/dsh-tools/lib/types/json-schema.js");
    return (await import(pathToFileURL(p).href)).validateJsonSchemaValue;
  } catch { return null; }
}

test("Leader 交 completed（assignment running 待收口）且 sponsor 有 inject：原文静默 inject 不 steer；终态原文无丢失，官方 schema 通过", async (t) => {
  const validate = await officialValidator();
  const tmp = withTempDir("b14-report-inj-");
  t.after(() => tmp.cleanup());
  const { engine } = makeEngine(tmp.dir, makeRunner());
  engine.disposed = false; engine.quarantined = false; engine.readOnly = false;
  const team = engine.teamRoster.hire({ workspaceId: "ws-b14", workspacePath: tmp.dir, name: "备包组", charter: "备包", maxWorkers: 1, leaderSessionId: "leader-b14", sponsorSessionId: "sponsor-b14", at: AT });
  engine.teamRoster.beginAssignment({ teamId: team.id, goal: "备包任务", doneWhen: "有结果", at: AT });

  const injected = [];
  const sponsorAgent = { id: "sponsor-b14", status: "idle", inject(m) { injected.push(m); } };
  engine.ctx.get = ((orig) => (name) => (name === "agents" ? { get: (id) => (id === "sponsor-b14" ? sponsorAgent : null) } : orig(name)))(engine.ctx.get.bind(engine.ctx));
  let steerCalls = 0;
  engine.steerSession = async () => { steerCalls += 1; return { delivered: true }; };

  const tools = createTeamReportTools({ engine, stateDir: tmp.dir });
  const reportTool = tools.find((x) => x.name === "cluster_team_report");
  const res = await reportTool.execute(
    { kind: "completed", text: "【终局】已交付 1 包并完成自检，无遗留阻塞项。", evidence: ["work/MANIFEST.json"] },
    { agent: { sessionId: "leader-b14", id: "leader-b14" } },
  );
  assert.equal(res.ok, true, JSON.stringify(res).slice(0, 200));
  assert.equal(res.deliveryState, "delivered");
  assert.equal(injected.length, 1, "中间态报告原文经 inject 投递给 sponsor");
  assert.equal(steerCalls, 0, "没有立即 steer 唤醒 sponsor（避免与紧随其后的正式终态回执双份唤醒）");
  assert.match(injected[0].content[0].text, /【终局】已交付 1 包并完成自检/);
  assert.match(injected[0].content[0].text, /work\/MANIFEST\.json/);
  if (validate) assert.deepEqual(validate(reportTool.output.schema, res), []);

  // 对照：progress 汇报仍走原 steer 通道不变
  const resP = await reportTool.execute(
    { kind: "progress", text: "进度更新", evidence: ["work/p.json"] },
    { agent: { sessionId: "leader-b14", id: "leader-b14" } },
  );
  assert.equal(resP.ok, true);
  assert.equal(steerCalls, 1, "progress 保持原 steer 推送不变");
});

test("completed 在 sponsor 无 inject 的旧宿主/桩环境回退 steerSession 正常送达", async (t) => {
  const tmp = withTempDir("b14-report-fb-");
  t.after(() => tmp.cleanup());
  const { engine } = makeEngine(tmp.dir, makeRunner());
  engine.disposed = false; engine.quarantined = false; engine.readOnly = false;
  const team = engine.teamRoster.hire({ workspaceId: "ws-fb", workspacePath: tmp.dir, name: "备包组2", charter: "备包", maxWorkers: 1, leaderSessionId: "leader-fb", sponsorSessionId: "sponsor-fb", at: AT });
  engine.teamRoster.beginAssignment({ teamId: team.id, goal: "备包任务", doneWhen: "有结果", at: AT });
  engine.ctx.get = ((orig) => (name) => (name === "agents" ? { get: () => null } : orig(name)))(engine.ctx.get.bind(engine.ctx));
  let steered = 0;
  engine.steerSession = async () => { steered += 1; return { delivered: true }; };
  const reportTool = createTeamReportTools({ engine, stateDir: tmp.dir }).find((x) => x.name === "cluster_team_report");
  const res = await reportTool.execute({ kind: "completed", text: "完成", evidence: ["work/M.json"] }, { agent: { sessionId: "leader-fb", id: "leader-fb" } });
  assert.equal(res.ok, true);
  assert.equal(steered, 1);
});

test("kind=at 一次性定时唤醒尾注明确允许按 goal/执行书启动既定新批次；周期定时保持原防重复尾注", async (t) => {
  const tmp = withTempDir("b14-at-tail-");
  t.after(() => tmp.cleanup());
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  engine.disposed = false; engine.quarantined = false; engine.readOnly = false;
  store.saveCampaign({
    id: "c-at-tail", title: "定时批处理", objective: "每天 12:00 启动一批备包任务", status: "running", stage: "S2", workspaceId: "ws-at", workspace: { id: "ws-at", path: tmp.dir },
    createdAt: AT, updatedAt: AT, nodes: [], units: [], reports: [], events: [], policy: {}, supervisor: { sessionId: "owner-at" },
    taskEntry: { config: "watch", doneWhen: "启动 1 个批次", schedule: { timing: { kind: "at", at: "2026-12-26T04:00:00.000Z" } } },
  });
  let prompt = "";
  const origGet = engine.ctx.get.bind(engine.ctx);
  engine.ctx.get = (name) => (name === "schedule"
    ? { create: async (opts) => { prompt = opts.prompt; return { id: "sch_at_1", status: "active", createdAt: AT }; } }
    : origGet(name));
  const r1 = await engine.attachWatchSchedule("c-at-tail", { timing: { kind: "at", at: "2026-12-26T04:00:00.000Z" } });
  assert.equal(r1.ok, true, JSON.stringify(r1).slice(0, 200));
  assert.match(prompt, /按时启动既定任务、不属于重复交办/);
  assert.doesNotMatch(prompt, /没有新事件就结束本轮/);

  store.saveCampaign({
    id: "c-every-tail", title: "周期巡检", objective: "周期检查", status: "running", stage: "S2", workspaceId: "ws-at", workspace: { id: "ws-at", path: tmp.dir },
    createdAt: AT, updatedAt: AT, nodes: [], units: [], reports: [], events: [], policy: {}, supervisor: { sessionId: "owner-at" },
    taskEntry: { config: "watch", doneWhen: "检查完成", schedule: { timing: { kind: "every", every_seconds: 3600 } } },
  });
  const r2 = await engine.attachWatchSchedule("c-every-tail", { timing: { kind: "every", every_seconds: 3600 } });
  assert.equal(r2.ok, true);
  assert.match(prompt, /没有新事件就结束本轮，不要重复交办已有工作/);
  assert.doesNotMatch(prompt, /按时启动既定任务/);
});
