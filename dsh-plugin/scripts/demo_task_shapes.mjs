#!/usr/bin/env node
// 极简构型 demo：用真实模块验证 single / batch(items)+MapReduce / teamId / watch / gated / plan 六种构型。
// 不连生产实例、不写生产目录；仅在临时目录创建 3 个小文件并跑真实工作池领取/完成/独立复核/进度提醒。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { normalizeTaskStart } from "../lib/task-entry.js";
import { applyWorkQueue, workQueueNext, workQueueComplete, workQueueVerify, normalizeWorkPlan } from "../lib/work-queue.js";
import { buildMapReduceProgressLines } from "../lib/index.js";

const root = mkdtempSync(path.join(tmpdir(), "ac-shape-demo-"));
const ws = path.join(root, "ws");
mkdirSync(ws, { recursive: true });
writeFileSync(path.join(ws, "a.txt"), "alpha\nbeta\n");
writeFileSync(path.join(ws, "b.txt"), "one\ntwo\nthree\n");
writeFileSync(path.join(ws, "c.txt"), "solo\n");
const AT = "2026-12-27T14:00:00.000Z";
const cases = [];
const check = (name, fn) => {
  try { const detail = fn(); cases.push({ name, ok: true, detail: detail || "" }); }
  catch (error) { cases.push({ name, ok: false, detail: String(error?.message || error) }); }
};

check("single：单点小任务（3 文件总行数）", () => {
  const r = normalizeTaskStart({ action: "start", goal: "统计 3 个文件行数并给出总行数", doneWhen: "给出总行数并核对", boundary: { writeScope: [ws] } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.value.config, "single");
  return `config=${r.value.config} mode=${r.value.mode}`;
});

check("batch(items) / MapReduce：3 片真实领取→完成→独立复核→进度提醒", () => {
  const campaign = {
    id: "c-demo-batch", title: "demo", objective: "统计 3 个文件行数", status: "running", stage: "S2",
    workspaceId: "ws-demo", workspace: { id: "ws-demo", path: ws }, createdAt: AT, updatedAt: AT,
    nodes: ["a.txt", "b.txt", "c.txt"].map((id) => ({ id, kind: "unit", status: "pending" })),
    units: ["a.txt", "b.txt", "c.txt"].map((id) => ({ id, status: "pending" })),
    reports: [], policy: {}, supervisor: null, taskEntry: { config: "batch" },
  };
  const norm = normalizeTaskStart({ action: "start", goal: "统计 3 个文件行数并给出总行数", doneWhen: "给出总行数", items: ["a.txt", "b.txt", "c.txt"] });
  assert.equal(norm.ok, true);
  assert.equal(norm.value.config, "batch");
  assert.equal(norm.value.items.length, 3);
  const applied = applyWorkQueue(campaign, { items: ["a.txt", "b.txt", "c.txt"], doneWhen: "给出总行数", now: AT });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const owners = ["teamA", "teamB", "teamC"].map((id) => ({ kind: "team", id, sessionId: `s-${id}` }));
  const claims = [];
  for (const owner of owners) {
    const r = workQueueNext(campaign, { owner, ownerKey: `team:${owner.id}`, teamId: owner.id, sessionId: owner.sessionId, limit: 1, nowMs: Date.parse(AT) });
    assert.equal(r.ok, true, JSON.stringify(r));
    claims.push(r);
  }
  assert.equal(new Set(claims.map((c) => c.itemId)).size, 3, "3 队必须领到不同片（原子领取）");
  for (let i = 0; i < claims.length; i += 1) {
    const c = claims[i];
    const done = workQueueComplete(campaign, {
      claimId: c.claimId, outcome: "delivered", summary: `统计完成 ${c.itemId}`, evidence: [`file:${path.join(ws, ["a.txt", "b.txt", "c.txt"][i])}:1`],
      ownerKey: `team:${owners[i].id}`, sessionId: owners[i].sessionId, nowMs: Date.parse(AT) + 1000 + i,
    });
    assert.equal(done.ok, true, JSON.stringify(done));
    const verified = workQueueVerify(campaign, {
      itemId: c.itemId, verifierSessionId: `verifier-${i}`, evidence: ["review:line-count-ok"], summary: "独立核对行数/证据通过",
      now: new Date(Date.parse(AT) + 5000 + i).toISOString(),
    });
    assert.equal(verified.ok, true, JSON.stringify(verified));
  }
  const engine = {
    teamRoster: { list: () => [] },
    store: {
      listCampaigns: () => [{ id: "c-demo-batch", status: "running", workspaceId: "ws-demo" }],
      getCampaign: () => campaign,
    },
  };
  const text = buildMapReduceProgressLines(engine, new Set(["ws-demo"])).join("\n");
  assert.match(text, /c-demo-batch（batch）/);
  assert.match(text, /工作池 c-demo-batch：分片 total=3/);
  assert.match(text, /verified=3/);
  assert.match(text, /活动 claims=0/);
  assert.match(text, /reduce 时机/);
  return "3 teams claimed a/b/c distinctly → delivered → verified=3 → batch progress + reduce hint";
});

check("batch 防重复：重复 items 在池初始化前拒绝", () => {
  const campaign = {
    id: "c-demo-dup", status: "running", workspaceId: "ws-demo", workspace: { id: "ws-demo", path: ws },
    nodes: [{ id: "u1", kind: "unit", status: "pending" }, { id: "u2", kind: "unit", status: "pending" }],
    units: [{ id: "u1", status: "pending" }, { id: "u2", status: "pending" }], createdAt: AT, updatedAt: AT,
  };
  const bad = applyWorkQueue(campaign, { items: ["a.txt", "a.txt"], doneWhen: "总行数", now: AT });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "QUEUE_ITEM_DUPLICATE");
  return "QUEUE_ITEM_DUPLICATE";
});

check("teamId+workerLimit：固定团队预分片交办形状（无原子领片，非多片首选）", () => {
  const r = normalizeTaskStart({ action: "start", goal: "统计 2 个文件行数", doneWhen: "有证据", teamId: "team-demo", boundary: { workerLimit: 1 } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.value.config, "single");
  assert.equal(r.value.teamId, "team-demo");
  const workerLimit = r.value.workerLimit ?? r.value.boundary?.workerLimit;
  assert.equal(workerLimit, 1);
  return `config=${r.value.config} teamId=${r.value.teamId} workerLimit=${workerLimit}`;
});

check("watch：每 60 秒检查一次（周期值守形状）", () => {
  const r = normalizeTaskStart({ action: "start", goal: "每 60 秒检查新文件并补派", doneWhen: "发现时补派", schedule: { timing: { kind: "every", every_seconds: 60 } } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.value.config, "watch");
  assert.deepEqual(r.value.schedule.timing, { kind: "every", every_seconds: 60 });
  return `config=${r.value.config} schedule=${JSON.stringify(r.value.schedule.timing)}`;
});

check("gated：batch + 真人 project_final 关口", () => {
  const r = normalizeTaskStart({ action: "start", goal: "写入结果文件", doneWhen: "真人签后完成", items: ["a.txt"], gates: ["project_final"] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.value.config, "batch");
  assert.equal(r.value.mode, "gated");
  assert.deepEqual(r.value.gates, ["project_final"]);
  return `config=${r.value.config} mode=${r.value.mode} gates=${r.value.gates.join(",")}`;
});

check("plan：WorkPlan 3 项规划形状", () => {
  const p = normalizeWorkPlan({ goal: "统计 3 个文件行数", items: ["a", "b", "c"].map((id) => ({ id, goal: `${id}.txt 行数`, doneWhen: "有证据" })) });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.match(p.value.planId, /^plan_/);
  assert.deepEqual(p.value.items.map((i) => i.id), ["a", "b", "c"]);
  return `planId=${p.value.planId} items=${p.value.items.length}`;
});

console.log(`Task-shape demo: ${cases.every((c) => c.ok) ? "PASS" : "FAIL"} (${cases.filter((c) => c.ok).length}/${cases.length}) ws=${ws}`);
for (const c of cases) console.log(`${c.ok ? "✓" : "✗"} ${c.name} — ${c.detail}`);
if (process.argv.includes("--json")) console.log(JSON.stringify(cases, null, 2));
rmSync(root, { recursive: true, force: true });
process.exit(cases.every((c) => c.ok) ? 0 : 1);
