// 06:18 两位负责人反馈的小改进回归：纯通知不唤醒空闲会话、【终局】progress 首轮收口、一屏看全在跑、验收效率提示。
import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { createPeerTools, resolveActiveLeads } from "../lib/peer-comm.js";
import { createClusterTools } from "../lib/tools.js";
import { narrowTaskParameters } from "../lib/role-tool-profile.js";
import { roleRule } from "../lib/role-rules.js";
import { teamReportJournalPath } from "../lib/team-report.js";
import { makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

const AT = "2026-12-25T06:20:00.000Z";

async function officialValidator() {
  try {
    const p = join(homedir(), ".dsh/runtime/node_modules/@deepseek-ai/dsh-tools/lib/types/json-schema.js");
    return (await import(pathToFileURL(p).href)).validateJsonSchemaValue;
  } catch { return null; }
}

test("peer 三轨投递：默认 needsReply=false 走 followup 排队（空闲醒、忙时不打断）；ask 或显式 wake=true 走 steer；显式 wake=false 纯 inbox 可查", async (t) => {
  const tmp = withTempDir("b18-peer-modes-");
  t.after(() => tmp.cleanup());
  const campaigns = [{
    id: "c-p", status: "running", workspaceId: "ws-p",
    supervisor: { sessionId: "s-po" },
    nodes: [
      { id: "n1", kind: "unit", teamRole: "lead", status: "running", sessionId: "s-a1", title: "甲组" },
      { id: "n2", kind: "unit", teamRole: "lead", status: "running", sessionId: "s-a2", title: "乙组" },
    ],
  }];
  const map = new Map(campaigns.map((c) => [c.id, c]));
  const steers = [], injects = [], followups = [];
  const targetAgent = { id: "s-a1", status: "running", followup(m) { followups.push(m); }, inject(m) { injects.push(m); }, steer(m) { steers.push(m); } };
  const engine = {
    store: { dir: tmp.dir },
    list: () => campaigns.map((c) => ({ id: c.id, status: c.status, workspaceId: c.workspaceId })),
    get: (id) => map.get(id) || null,
    workspaceIdOf: (c) => c?.workspaceId,
    ensureWritable() {},
    ctx: { get: (n) => (n === "agents" ? { get: (sid) => (sid === "s-a1" ? targetAgent : null) } : null) },
    isProjectOwnerStoodDown: () => false,
    async steerSession(sessionId, payload) { steers.push({ sessionId, payload }); return { delivered: true, via: "steer" }; },
  };
  const tools = Object.fromEntries(createPeerTools({ engine }).map((x) => [x.name, x]));
  const target = resolveActiveLeads(engine).find((l) => JSON.stringify(l).includes("s-a1"));
  const toLeadId = target.leadId || target.id;
  const exec = { agent: { sessionId: "s-a2", id: "s-a2" } };

  const r1 = await tools.cluster_peer_send.execute({ toLeadId, kind: "notice", text: "纯背景进度告知", needsReply: false }, exec);
  assert.equal(r1.ok, true);
  assert.equal(r1.deliveryMode, "followup_queue");
  assert.equal(followups.length, 1, "走 followup 排队到下一回合");
  assert.equal(steers.length, 0, "不用 steer 打断当前回合");

  const r2 = await tools.cluster_peer_send.execute({ toLeadId, kind: "receipt", text: "纯知会回执", needsReply: false }, exec);
  assert.equal(r2.ok, true);
  assert.equal(r2.deliveryMode, "followup_queue");
  assert.equal(followups.length, 2);

  // 默认 handoff（needsReply=false、未传 wake）仍走 followup 排队，不被 wake=false 收紧误改。
  const rHandoff = await tools.cluster_peer_send.execute({ toLeadId, kind: "handoff", text: "默认交接排队", needsReply: false }, exec);
  assert.equal(rHandoff.ok, true, rHandoff.text);
  assert.equal(rHandoff.deliveryMode, "followup_queue");
  assert.equal(followups.length, 3);

  // ask 或 needsReply=true 仍即时 steer
  const rAsk = await tools.cluster_peer_send.execute({ toLeadId, kind: "ask", text: "请立即核对", needsReply: true }, exec);
  assert.equal(rAsk.ok, true);
  assert.equal(rAsk.deliveryMode, "steer_wake");
  assert.equal(steers.length, 1);

  // 显式 wake=true 强制 steer 插话
  const rForce = await tools.cluster_peer_send.execute({ toLeadId, kind: "receipt", text: "紧急打断用", needsReply: false, wake: true }, exec);
  assert.equal(rForce.ok, true);
  assert.equal(rForce.deliveryMode, "steer_wake");
  assert.equal(steers.length, 2);

  // 显式 wake=false 纯背景归档：不 followup、不 steer、不 inject，入可读 inbox
  const r3 = await tools.cluster_peer_send.execute({ toLeadId, kind: "receipt", text: "显式纯背景回执不唤醒", needsReply: false, wake: false }, exec);
  assert.equal(r3.ok, true);
  assert.equal(r3.deliveryMode, "inbox_only");
  assert.match(r3.text, /未唤醒对方/);
  assert.equal(followups.length, 3);
  assert.equal(steers.length, 2);
  assert.equal(injects.length, 0);

  const badAsk = await tools.cluster_peer_send.execute({ toLeadId, kind: "ask", text: "禁静默 ask", wake: false }, exec);
  assert.equal(badAsk.ok, false);
  assert.equal(badAsk.status, 400);
  assert.equal(badAsk.code, "peer_invalid_args");
  assert.match(badAsk.text, /notice\/receipt/);
  const badHandoff = await tools.cluster_peer_send.execute({ toLeadId, kind: "handoff", text: "禁静默 handoff", wake: false }, exec);
  assert.equal(badHandoff.ok, false, "handoff 不支持 wake=false 静默归档");
  assert.equal(badHandoff.status, 400);
  assert.equal(badHandoff.code, "peer_invalid_args");
  assert.match(badHandoff.text, /ask\/handoff/);
  const badNoticeReply = await tools.cluster_peer_send.execute({ toLeadId, kind: "notice", text: "需要回复却静默", needsReply: true, wake: false }, exec);
  assert.equal(badNoticeReply.ok, false, "needsReply=true 不允许 wake=false 静默归档");
  assert.equal(badNoticeReply.status, 400);
  assert.equal(badNoticeReply.code, "peer_invalid_args");
  assert.match(badNoticeReply.text, /needsReply/);

  // inbox 查到直发给本 lead 的全部 6 条（5 条唤醒/排队 + 1 条 wake=false）
  const ib = await tools.cluster_peer_inbox.execute({ sinceSeq: 0 }, { agent: { sessionId: "s-a1", id: "s-a1" } });
  assert.equal(ib.ok, true);
  assert.equal(ib.count, 6, `inbox 应查到全部 6 条直发消息（实际 ${ib.count}）`);
  const silentOne = ib.entries.find((e) => e.commId === r3.commId);
  assert.ok(silentOne && silentOne.deliveryMode === "inbox_only" && silentOne.wake === false);

  const stranger = await tools.cluster_peer_inbox.execute({ sinceSeq: 0 }, { agent: { sessionId: "s-stranger", id: "s-stranger" } });
  assert.equal(stranger.count, 0, "无关会话仍查不到别人的直发消息");
});

test("peer text 上限对齐 4000 字：3500 字正常投递；4001 字返回 currentLength/limit/excessLength 与精简建议且过官方 schema", async (t) => {
  const validate = await officialValidator();
  const tmp = withTempDir("b18-len-");
  t.after(() => tmp.cleanup());
  const campaigns = [{
    id: "c-p", status: "running", workspaceId: "ws-p", supervisor: { sessionId: "s-po" },
    nodes: [
      { id: "n1", kind: "unit", teamRole: "lead", status: "running", sessionId: "s-a1", title: "甲组" },
      { id: "n2", kind: "unit", teamRole: "lead", status: "running", sessionId: "s-a2", title: "乙组" },
    ],
  }];
  const map = new Map(campaigns.map((c) => [c.id, c]));
  const engine = {
    store: { dir: tmp.dir },
    list: () => campaigns.map((c) => ({ id: c.id, status: c.status, workspaceId: c.workspaceId })),
    get: (id) => map.get(id) || null,
    workspaceIdOf: (c) => c?.workspaceId,
    ensureWritable() {},
    async steerSession() { return { delivered: true, via: "steer" }; },
  };
  const tools = Object.fromEntries(createPeerTools({ engine }).map((x) => [x.name, x]));
  const toLeadId = (resolveActiveLeads(engine).find((l) => JSON.stringify(l).includes("s-a1"))).leadId;
  const exec = { agent: { sessionId: "s-a2", id: "s-a2" } };

  const okR = await tools.cluster_peer_send.execute({ toLeadId, kind: "receipt", text: "域".repeat(3500), wake: false }, exec);
  assert.equal(okR.ok, true, "3500 字在 4000 上限内可正常投递");

  const longText = "x".repeat(4001);
  const badR = await tools.cluster_peer_send.execute({ toLeadId, kind: "receipt", text: longText }, exec);
  assert.equal(badR.ok, false);
  assert.equal(badR.status, 400);
  assert.equal(badR.currentLength, 4001);
  assert.equal(badR.limit, 4000);
  assert.equal(badR.excessLength, 1);
  assert.match(badR.text, /实际 4001 字，超出 1 字/);
  assert.ok(Array.isArray(badR.fixHints) && badR.fixHints.length >= 1);
  if (validate) assert.deepEqual(validate(tools.cluster_peer_send.output.schema, badR), [], "超限失败输出通过官方 output.schema");
});

test("【终局】开头的 progress 首轮即可作终局报告收口（无需补催）；普通 progress 仍需等补催或 completed", async (t) => {
  const tmp = withTempDir("b12-finalmark-");
  t.after(() => tmp.cleanup());
  const { engine } = makeEngine(tmp.dir, makeRunner());
  const team = engine.teamRoster.hire({ workspaceId: "ws-fm", workspacePath: tmp.dir, name: "审计组", charter: "审计", maxWorkers: 1, leaderSessionId: "lead-fm", at: AT });
  const a1 = engine.teamRoster.beginAssignment({ teamId: team.id, goal: "允许 0 包", doneWhen: "packets<=N 且 JSON 合法", at: AT }).assignment;
  const dir = engine.teamJournalDirectory();
  mkdirSync(dir, { recursive: true });
  const file = teamReportJournalPath(dir);
  writeFileSync(file, "");
  appendFileSync(file, JSON.stringify({ id: "tr-n1", seq: 1, at: new Date().toISOString(), teamId: team.id, assignmentId: a1.id, kind: "progress", text: "中间还在跑", evidence: ["work/p.md"] }) + "\n");
  assert.equal(engine.teamAssignmentFinalReport(team.id, a1.id), null);
  appendFileSync(file, JSON.stringify({ id: "tr-fin1", seq: 2, at: new Date().toISOString(), teamId: team.id, assignmentId: a1.id, kind: "progress", text: "【终局】已核对 doneWhen，0 包（packets=[]）为最终结论", evidence: ["work/MANIFEST.json"] }) + "\n");
  const fin = engine.teamAssignmentFinalReport(team.id, a1.id);
  assert.ok(fin);
  assert.equal(fin.reportId, "tr-fin1");
  assert.match(fin.reportSummary, /【终局】/);
});

test("cluster_task list 可选 include_team_assignments 一屏列出本区 running 团队 assignment；窄 schema 保留参数且官方 output.schema 通过", async (t) => {
  const validate = await officialValidator();
  const tmp = withTempDir("b12-list-");
  t.after(() => tmp.cleanup());
  const wsPath = join(tmp.dir, "ws"); mkdirSync(wsPath, { recursive: true });
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  engine.disposed = false; engine.quarantined = false; engine.readOnly = false;
  store.saveCampaign({
    id: "c-l1", title: "l1", objective: "l1", status: "running", stage: "S2", workspaceId: "ws-l1", workspace: { id: "ws-l1", path: wsPath },
    createdAt: AT, updatedAt: AT, nodes: [], units: [], reports: [], events: [], policy: {}, supervisor: null,
  });
  assert.equal(engine.claimProjectOwner({ workspaceId: "ws-l1", sessionId: "owner-l1", agentName: "负责人" }).ok, true);
  const team = engine.teamRoster.hire({ workspaceId: "ws-l1", workspacePath: wsPath, name: "在跑组", charter: "执行", maxWorkers: 1, leaderSessionId: "lead-l1", at: AT });
  const a1 = engine.teamRoster.beginAssignment({ teamId: team.id, goal: "在跑的团队交办", doneWhen: "完成", at: AT }).assignment;
  assert.equal(engine.persistTeamState(), true);

  const tools = createClusterTools({ engine, version: "test", withPublicTeam: true });
  const taskTool = tools.find((x) => x.name === "cluster_task");
  const exec = { agent: { id: "owner-l1", cwd: wsPath } };

  const defR = await taskTool.execute({ action: "list" }, exec);
  assert.equal(defR.teamAssignments, undefined, "默认 list 不附带团队 assignment 字段");

  const fullR = await taskTool.execute({ action: "list", include_team_assignments: true }, exec);
  assert.equal(fullR.ok, true);
  assert.equal(fullR.teamAssignmentCount, 1);
  assert.equal(fullR.teamAssignments[0].assignmentId, a1.id);
  assert.match(fullR.text, new RegExp(a1.id));
  if (validate) assert.deepEqual(validate(taskTool.output.schema, fullR), [], "list include_team_assignments 输出通过官方 schema");

  // 窄 schema 验证 Owner list 参数包含 include_team_assignments
  const narrow = narrowTaskParameters(taskTool.parameters, roleRule("projectOwner").task, "projectOwner");
  assert.ok(narrow.properties.include_team_assignments, "Owner 窄 schema 包含 include_team_assignments");

  // 验收 prompt 含效率指令（避免重做生产探索）
  const vp = engine._queueVerifierPrompt({ objective: "目标", workQueue: { goal: "g" } }, { id: "u1", goal: "g", doneWhen: "pytest -q ok" }, { id: "v1" });
  assert.match(vp, /不要重做生产探索/);
});
