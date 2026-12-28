import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTeamReportTools, readTeamReportJournal } from "../lib/team-report.js";

const exec = (sessionId) => ({ agent: { sessionId } });
const team = (extra = {}) => ({
  id: "team-1", name: "常驻测试组", status: "active", workspaceId: "ws-1",
  sponsorSessionId: "project-owner-1", leader: { sessionId: "leader-1" }, maxWorkers: 2,
  assignments: [{ id: "a1", state: "running" }], ...extra,
});

function fixture(engineExtra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ac-team-report-"));
  const calls = [];
  const engine = {
    teamList: () => [team()],
    steerSession: async (sessionId, payload) => { calls.push({ sessionId, payload }); return { delivered: true }; },
    ...engineExtra,
  };
  const tools = Object.fromEntries(createTeamReportTools({ engine, stateDir: dir, now: () => Date.parse("2026-12-22T04:00:00Z") })
    .map((tool) => [tool.name, tool]));
  return { dir, calls, engine, tools };
}

test("team_report 仅常驻 Leader→本队 sponsor；独立 journal、delivered 回执、不可信标注", async () => {
  const f = fixture();
  try {
    const res = await f.tools.cluster_team_report.execute({ kind: "blocked", text: "需要 项目负责人 决策：选择 A 或 B。", teamId: "other" }, exec("leader-1"));
    assert.equal(res.ok, false, "不得接受任意 teamId 参数");
    const ok = await f.tools.cluster_team_report.execute({ kind: "blocked", text: "需要 项目负责人 决策：选择 A 或 B。" }, exec("leader-1"));
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.deliveryState, "delivered");
    assert.equal(ok.delivered, true);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].sessionId, "project-owner-1", "只能投递到设岗记录的 sponsor");
    assert.match(f.calls[0].payload.text, /【常驻团队汇报 · blocked】/);
    assert.match(f.calls[0].payload.text, /非人类授权，仅作进展参考/);
    assert.match(f.calls[0].payload.text, /数据边界/);
    assert.doesNotMatch(f.calls[0].payload.text, /非人类委托人|受管 lead agent-peer 消息/);
    assert.equal(f.calls[0].payload.source.kind, "plugin-team-report");
    const ids = readTeamReportJournal(join(f.dir, "team-reports.jsonl"));
    assert.equal(ids.length, 1);
    assert.equal(ids[0].deliveryState, "delivered");
    assert.equal(ids[0].kind, "blocked");
    assert.equal(ids[0].assignmentId, "a1");
    const noLeader = await f.tools.cluster_team_report.execute({ text: "x" }, exec("member-1"));
    assert.equal(noLeader.ok, false);
    assert.equal(noLeader.code, "team_report_not_leader");
    const bad = await f.tools.cluster_team_report.execute({ text: "Bearer secret-token-value" }, exec("leader-1"));
    assert.equal(bad.ok, false);
    assert.equal(bad.code, "team_report_payload_rejected");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("team_reports 仅 sponsor 可读，支持 teamId/sinceSeq/limit；失败投递留 failed 记录", async () => {
  const f = fixture({ steerSession: async () => ({ delivered: false, reason: "no_agent" }) });
  try {
    const send = await f.tools.cluster_team_report.execute({ text: "交付失败测试" }, exec("leader-1"));
    assert.equal(send.ok, false);
    assert.equal(send.code, "team_report_delivery_failed");
    assert.equal(send.deliveryState, "failed");
    const saved = readTeamReportJournal(join(f.dir, "team-reports.jsonl"));
    assert.equal(saved[0].deliveryState, "failed");
    assert.equal(saved[0].error, "no_agent");
    const sponsor = await f.tools.cluster_team_reports.execute({ teamId: "team-1" }, exec("project-owner-1"));
    assert.equal(sponsor.ok, true);
    assert.equal(sponsor.count, 1);
    assert.equal(sponsor.entries[0].deliveryState, "failed");
    assert.equal(sponsor.entries[0].text, "交付失败测试");
    const other = await f.tools.cluster_team_reports.execute({}, exec("project-owner-2"));
    assert.equal(other.count, 0, "非 sponsor 的 项目负责人 看不到");
    const future = await f.tools.cluster_team_reports.execute({ sinceSeq: 999 }, exec("project-owner-1"));
    assert.equal(future.count, 0);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("team_report 无 sponsor、退役团队与非 Leader 都 fail-closed；journal 不写其他账本", async () => {
  const f = fixture({ teamList: () => [team({ status: "retired", sponsorSessionId: null })] });
  try {
    const r = await f.tools.cluster_team_report.execute({ text: "x" }, exec("leader-1"));
    assert.equal(r.ok, false);
    assert.equal(r.code, "team_report_retired");
    const noSponsor = await f.tools.cluster_team_report.execute({ text: "x" }, exec("leader-1"));
    assert.equal(noSponsor.ok, false);
    assert.equal(noSponsor.code, "team_report_retired");
    const noLeader = await f.tools.cluster_team_report.execute({ text: "x" }, exec("lead-other"));
    assert.equal(noLeader.ok, false);
    assert.equal(noLeader.code, "team_report_not_leader");
    assert.equal(readTeamReportJournal(join(f.dir, "team-reports.jsonl")).length, 0);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});
