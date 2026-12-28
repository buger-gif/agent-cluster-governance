import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";
import { PanelServer } from "../lib/server.js";

const metricCampaign = (id, workspaceId, workspacePath) => ({
  id, title: id, objective: "指标归属测试", status: "running", stage: "S2",
  workspaceId, workspace: { id: workspaceId, path: workspacePath },
  createdAt: "2026-12-24T00:00:00.000Z", updatedAt: "2026-12-24T00:00:00.000Z",
  nodes: [], units: [], reports: [], events: [], policy: {}, supervisor: null,
});

const metric = (key, value, over = {}) => ({
  key, label: `${key} 指标`, value, unit: "个", asOf: "2026-01-01T00:00:01.000Z",
  evidence: `results/${key}.json`, ...over,
});

test("项目指标：项目负责人 固化、每项目≤3、只更新同名 key、持久回读且不产生 campaign/通知/P0", () => {
  const tmp = withTempDir("work-metrics-");
  try {
    const { engine } = makeEngine(tmp.dir, makeRunner());
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-a", sessionId: "project-owner-a", agentName: "项目负责人 A" }).ok, true);
    const events = [];
    engine.subscribe((event) => events.push(event));
    for (const [key, value] of [["confirmed", 3], ["probe_outcome", 8], ["probe_request", 12]]) {
      const reported = engine.reportWorkMetric({
        workspaceId: "ws-a", sessionId: "project-owner-a",
        metric: metric(key, value, { source: "cluster_task.report" }),
      });
      assert.equal(reported.ok, true, JSON.stringify(reported));
      assert.equal(reported.metric.asOf, "2026-01-01T00:00:01.000Z");
    }
    assert.deepEqual(engine.workMetrics().metrics.map((item) => item.key), ["confirmed", "probe_outcome", "probe_request"]);
    assert.ok(engine.workMetrics().metrics.every((item) => item.workspaceId === "ws-a" && item.source === "cluster_task.report"));
    assert.equal(engine.workMetrics().metrics.some((item) => item.accepted || item.humanDecision), false);
    const fourth = engine.reportWorkMetric({ workspaceId: "ws-a", sessionId: "project-owner-a", metric: metric("candidate", 99) });
    assert.equal(fourth.code, "METRIC_LIMIT_EXCEEDED");
    assert.equal(engine.workMetrics().metrics.length, 3, "拒绝第四项后已有指标不变");
    const updated = engine.reportWorkMetric({
      workspaceId: "ws-a", sessionId: "project-owner-a", metric: metric("confirmed", 4, { evidence: "results/confirmed-v2.json" }),
    });
    assert.equal(updated.ok, true);
    assert.equal(engine.workMetrics().metrics.length, 3, "同名 key 更新不占新名额");
    assert.equal(engine.workMetrics().metrics.find((item) => item.key === "confirmed").value, 4);
    assert.equal(engine.workMetrics().metrics.find((item) => item.key === "confirmed").evidence, "results/confirmed-v2.json");
    const forbidden = engine.reportWorkMetric({ workspaceId: "ws-a", sessionId: "not-projectOwner", metric: metric("candidate", 1) });
    assert.equal(forbidden.code, "METRIC_OWNER_REQUIRED");
    assert.equal(events.length, 0, "指标存取不推送通知、不生成 humanDecision/P0");
    assert.equal(engine.store.listCampaigns().length, 0, "指标不是新 campaign，不占工作卡");

    const reopened = makeEngine(tmp.dir, makeRunner());
    const loaded = reopened.engine.loadWorkMetricsState();
    assert.equal(loaded.loaded, true);
    assert.equal(loaded.count, 3);
    const readBack = reopened.engine.workMetrics().metrics;
    assert.equal(readBack.length, 3);
    assert.equal(readBack.find((item) => item.key === "confirmed").value, 4);
  } finally {
    tmp.cleanup();
  }
});

test("项目指标：输入校验失败不写半截，other workspace 指标不混入", () => {
  const tmp = withTempDir("work-metrics-validation-");
  try {
    const { engine } = makeEngine(tmp.dir, makeRunner());
    engine.claimProjectOwner({ workspaceId: "ws-a", sessionId: "project-owner-a" });
    engine.claimProjectOwner({ workspaceId: "ws-b", sessionId: "project-owner-b" });
    assert.equal(engine.reportWorkMetric({ workspaceId: "ws-a", sessionId: "project-owner-a", metric: metric("confirmed", "3") }).ok, true);
    assert.equal(engine.reportWorkMetric({ workspaceId: "ws-b", sessionId: "project-owner-b", metric: metric("confirmed", 7) }).ok, true);
    for (const bad of [
      metric("", 1), metric("bad-evidence", 1, { evidence: "" }),
      metric("bad-value", Infinity), metric("bad-as-of", 1, { asOf: "not-a-date" }),
    ]) {
      const result = engine.reportWorkMetric({ workspaceId: "ws-a", sessionId: "project-owner-a", metric: bad });
      assert.equal(result.ok, false);
      assert.equal(result.code, "METRIC_INVALID");
    }
    const all = engine.workMetrics().metrics;
    assert.equal(all.length, 2);
    assert.equal(all.find((item) => item.workspaceId === "ws-a").value, "3");
    assert.equal(all.find((item) => item.workspaceId === "ws-b").value, 7);
  } finally {
    tmp.cleanup();
  }
});


const projectSeed = () => ({
  name: "示例样本项目",
  goal: "交付 20 份经过独立复核的样本验证",
  doneWhen: "20 份实证通过独立复核",
  stage: "阶段一",
  northStar: {
    key: "confirmed", label: "样本验证数", value: 0, unit: "份",
    asOf: "2026-12-22T05:00:00.000Z", evidence: "results/confirmed-zero.md",
  },
  outcomeMetrics: [
    metric("candidate", 12), metric("probe_request", 7), metric("confirmed", 0),
  ],
  funnel: {
    title: "验证漏斗", asOf: "2026-12-22T05:00:00.000Z",
    stages: [
      { label: "候选", value: 12 }, { label: "probe_request", value: 7 },
      { label: "probe_outcome", value: null }, { label: "confirmed", value: 0 },
    ],
  },
  finalResult: {
    goalReached: false, summary: "阶段目标尚未达成",
    evidence: ["results/final-stage.md"], residualRisks: ["样本仍然偏少"],
    nextAction: { owner: "agent", verb: "next", text: "继续扩大有效样本" },
  },
  humanDecisions: [{ kind: "approval", id: "ap-1", text: "人工确认了本期口径" }],
  reports: [
    { id: "rp-1", kind: "progress", text: "候选 12 份已登记", at: "2026-12-22T05:10:00.000Z" },
    { id: "rp-2", kind: "progress", text: "两份实证已经独立复核", at: "2026-12-22T05:20:00.000Z" },
  ],
});

test("项目种子：workMetrics 真运行提供 projects，零值保留、写指标不丢种子、重启可回读", () => {
  const tmp = withTempDir("project-seed-runtime-");
  try {
    const { engine } = makeEngine(tmp.dir, makeRunner());
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-seed", sessionId: "project-owner-seed", agentName: "项目负责人" }).ok, true);
    const events = [];
    engine.subscribe((event) => events.push(event));
    const saved = engine.saveProjectSeed({ workspaceId: "ws-seed", sessionId: "project-owner-seed", seed: projectSeed() });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.equal(saved.count, 3);
    assert.equal(saved.project.northStar.value, 0, "北极星真实零值必须保留");
    assert.equal(saved.project.finalResult.goalReached, false);
    assert.equal(saved.project.funnel.stages.find((stage) => stage.label === "probe_outcome").value, null, "缺数据不补零");
    assert.equal(saved.project.humanDecisions.length, 1);

    const raw = engine.workMetrics();
    assert.equal(Array.isArray(raw), false, "返回可同时携带 metrics 与 projects 的对象");
    assert.equal(raw.metrics.length, 3);
    assert.equal(raw.projects.length, 1);
    assert.equal(raw.projects[0].workspaceId, "ws-seed");
    assert.equal(raw.projects[0].goal, "交付 20 份经过独立复核的样本验证");
    assert.equal(raw.projects[0].northStar.value, 0);
    assert.equal(raw.projects[0].outcomeMetrics.length, 3);
    assert.deepEqual(raw.projects[0].funnel.stages.map((stage) => stage.value), [12, 7, null, 0]);
    assert.equal(raw.projects[0].reports.length, 2);
    assert.equal(events.length, 0, "种子存取不发送通知/触发人类决策");
    assert.equal(engine.store.listCampaigns().length, 0, "种子不是 campaign/不占工作卡");

    const updated = engine.reportWorkMetric({
      workspaceId: "ws-seed", sessionId: "project-owner-seed",
      metric: metric("confirmed", 1, { evidence: "results/confirmed-one.md" }),
    });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    const afterMetric = engine.workMetrics();
    assert.equal(afterMetric.projects[0].northStar.label, "样本验证数", "指标更新不擦掉项目种子");
    assert.equal(afterMetric.projects[0].reports.length, 2);
    assert.equal(afterMetric.projects[0].outcomeMetrics.find((item) => item.key === "confirmed").value, 1);

    const reopened = makeEngine(tmp.dir, makeRunner());
    const loaded = reopened.engine.loadWorkMetricsState();
    assert.equal(loaded.loaded, true);
    assert.equal(loaded.count, 3);
    const readBack = reopened.engine.workMetrics();
    assert.equal(readBack.projects.length, 1);
    assert.equal(readBack.projects[0].northStar.value, 0);
    assert.equal(readBack.projects[0].finalResult.summary, "阶段目标尚未达成");
    assert.equal(readBack.projects[0].funnel.stages[3].value, 0);
    assert.equal(readBack.projects[0].reports.length, 2);
    assert.equal(readBack.metrics.find((item) => item.key === "confirmed").value, 1);
  } finally {
    tmp.cleanup();
  }
});

test("项目种子：只允许本工作区在岗项目负责人写；坏载荷不写半截、不串区", () => {
  const tmp = withTempDir("project-seed-validation-");
  try {
    const { engine } = makeEngine(tmp.dir, makeRunner());
    engine.claimProjectOwner({ workspaceId: "ws-a", sessionId: "project-owner-a" });
    engine.claimProjectOwner({ workspaceId: "ws-b", sessionId: "project-owner-b" });
    const first = engine.saveProjectSeed({ workspaceId: "ws-a", sessionId: "project-owner-a", seed: { goal: "原目标" } });
    assert.equal(first.ok, true, JSON.stringify(first));

    assert.equal(engine.saveProjectSeed({ workspaceId: "ws-a", sessionId: "stranger", seed: { goal: "越权" } }).code, "PROJECT_SEED_OWNER_REQUIRED");
    assert.equal(engine.saveProjectSeed({ workspaceId: "ws-a", sessionId: "project-owner-b", seed: { goal: "跨区" } }).code, "PROJECT_SEED_OWNER_REQUIRED");
    assert.equal(engine.saveProjectSeed({ workspaceId: "ws-a", sessionId: "project-owner-a", seed: "不是对象" }).code, "PROJECT_SEED_INVALID");
    assert.equal(engine.saveProjectSeed({ workspaceId: "ws-a", sessionId: "project-owner-a", seed: { outcomeMetrics: ["a", "b", "c", "d"] } }).code, "METRIC_LIMIT_EXCEEDED");
    assert.equal(engine.saveProjectSeed({ workspaceId: "ws-a", sessionId: "project-owner-a", seed: { outcomeMetrics: [metric("bad", 1, { evidence: "" })] } }).code, "METRIC_INVALID");

    const raw = engine.workMetrics();
    assert.equal(raw.projects.length, 1, "坏载荷不产生/污染其他工作区项目");
    assert.equal(raw.projects[0].goal, "原目标");
    assert.equal(raw.metrics.length, 0);
    assert.equal(engine.saveProjectSeed({ workspaceId: "", sessionId: "project-owner-a", seed: {} }).code, "WORKSPACE_REQUIRED");
    assert.equal(engine.saveProjectSeed({ workspaceId: "ws-a", sessionId: "", seed: {} }).code, "SESSION_REQUIRED");
  } finally {
    tmp.cleanup();
  }
});

test("项目种子经 server.workbenchView 真引擎全链路：三指标、漏斗零值、结果卡与报告都进首页", () => {
  const tmp = withTempDir("project-seed-server-");
  try {
    const { engine } = makeEngine(tmp.dir, makeRunner());
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-int", sessionId: "project-owner-int", agentName: "项目负责人" }).ok, true);
    assert.equal(engine.saveProjectSeed({ workspaceId: "ws-int", sessionId: "project-owner-int", seed: projectSeed() }).ok, true);
    assert.equal(engine.reportWorkMetric({
      workspaceId: "ws-int", sessionId: "project-owner-int",
      metric: metric("candidate", 13, { evidence: "results/candidate-13.md" }),
    }).ok, true);
    const now = Date.parse("2026-12-22T06:00:00.000Z");
    const wb = PanelServer.prototype.workbenchView.call(
      { engine, config: { stateDir: tmp.dir }, logger: () => {}, nowMs: () => now },
      {
        campaigns: [], workspaces: [{ id: "ws-int", title: "项目一", path: tmp.dir }],
        projectOwners: engine.projectOwnersView(), now,
      },
    );
    assert.ok(wb, "真实引擎 + server 投影不为空");
    assert.equal(wb.projects.length, 1);
    const project = wb.projects[0];
    assert.equal(project.goal, "交付 20 份经过独立复核的样本验证");
    assert.equal(project.doneWhen, "20 份实证通过独立复核");
    assert.equal(project.stage, "阶段一");
    assert.equal(project.northStar.value, 0, "首页北极星零值不丢");
    assert.equal(project.outcomeMetrics.length, 3);
    assert.equal(project.outcomeMetrics.find((item) => item.key === "candidate").value, 13, "后续指标更新覆盖同 key 种子指标");
    assert.equal(project.funnel.stages.length, 4);
    assert.equal(project.funnel.stages.find((stage) => stage.label === "confirmed").value, 0);
    assert.equal(project.funnel.stages.find((stage) => stage.label === "probe_outcome").value, null);
    assert.equal(project.finalResult.goalReached, false);
    assert.equal(project.finalResult.residualRisks[0], "样本仍然偏少");
    assert.equal(project.reports.length, 2);
    assert.equal(project.reports[0].text, "两份实证已经独立复核");
    assert.equal(wb.sources.metrics, 3);
  } finally {
    tmp.cleanup();
  }
});

test("项目指标：B 区 primary 不能写 A；路径/ID 别名（primary 以路径登记、campaign 以 native id）正常固化", () => {
  const tmp = withTempDir("work-metrics-owner-alias-");
  try {
    const { engine, store } = makeEngine(tmp.dir, makeRunner());
    const pathA = join(tmp.dir, "ws-a");
    const pathB = join(tmp.dir, "ws-b");
    const pathC = join(tmp.dir, "ws-c");
    mkdirSync(pathA, { recursive: true });
    mkdirSync(pathB, { recursive: true });
    mkdirSync(pathC, { recursive: true });
    store.saveCampaign(metricCampaign("c-a", "ws-a", pathA));
    store.saveCampaign(metricCampaign("c-b", "ws-b", pathB));
    store.saveCampaign(metricCampaign("c-c", "ws-c", pathC));
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-b", sessionId: "s-owner-b", agentName: "负责人乙" }).ok, true);
    assert.equal(engine.claimProjectOwner({ workspaceId: pathA, sessionId: "s-path-a", agentName: "负责人甲" }).ok, true);
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-c", sessionId: "s-owner-c", agentName: "负责人丙" }).ok, true);

    const foreign = engine.reportWorkMetric({
      workspaceId: "ws-a", workspacePath: pathA, sessionId: "s-owner-b", metric: metric("foreign-write", 1),
    });
    assert.equal(foreign.ok, false);
    assert.equal(foreign.code, "METRIC_OWNER_REQUIRED");
    assert.equal(foreign.status, 403);
    assert.equal(engine.workMetrics().metrics.some((item) => item.workspaceId === "ws-a"), false, "越区写入不落盘");

    const pathPrimary = engine.reportWorkMetric({
      workspaceId: "ws-a", workspacePath: pathA, sessionId: "s-path-a", metric: metric("path-primary", 2),
    });
    assert.equal(pathPrimary.ok, true, JSON.stringify(pathPrimary));
    assert.equal(pathPrimary.metric.workspaceId, "ws-a");

    const nativePrimary = engine.reportWorkMetric({
      workspaceId: pathC, sessionId: "s-owner-c", metric: metric("native-primary", 3),
    });
    assert.equal(nativePrimary.ok, true, JSON.stringify(nativePrimary));
    assert.equal(nativePrimary.metric.workspaceId, pathC);

    const keys = engine.workMetrics().metrics.map((item) => item.key);
    assert.ok(keys.includes("path-primary") && keys.includes("native-primary"));
    assert.equal(keys.includes("foreign-write"), false);
  } finally {
    tmp.cleanup();
  }
});

test("项目指标：双锚点（workspaceId+workspacePath）混合身份 fail-closed 不落盘；保留单锚点别名/歧义与种子写入", () => {
  const tmp = withTempDir("work-metrics-mixed-anchor-");
  try {
    const { engine, store } = makeEngine(tmp.dir, makeRunner());
    const pathA = join(tmp.dir, "ws-a");
    const pathB = join(tmp.dir, "ws-b");
    const pathC = join(tmp.dir, "ws-c");
    const pathD = join(tmp.dir, "ws-d");
    const pathM = join(tmp.dir, "ws-m");
    for (const p of [pathA, pathB, pathC, pathD, pathM]) mkdirSync(p, { recursive: true });
    store.saveCampaign(metricCampaign("c-a", "ws-a", pathA));
    store.saveCampaign(metricCampaign("c-b", "ws-b", pathB));
    store.saveCampaign(metricCampaign("c-c", "ws-c", pathC));
    store.saveCampaign(metricCampaign("c-d", "ws-d", pathD));
    store.saveCampaign(metricCampaign("c-m1", "ws-m1", pathM));
    store.saveCampaign(metricCampaign("c-m2", "ws-m2", pathM));

    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-a", sessionId: "s-a", agentName: "负责人甲" }).ok, true);
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-b", sessionId: "s-b", agentName: "负责人乙" }).ok, true);
    assert.equal(engine.claimProjectOwner({ workspaceId: pathC, sessionId: "s-c", agentName: "负责人丙" }).ok, true);
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-d", sessionId: "s-d", agentName: "负责人丁" }).ok, true);
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-m1", sessionId: "s-m", agentName: "负责人戊" }).ok, true);
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-m2", sessionId: "s-m", agentName: "负责人戊" }).ok, true);

    const B7 = engine.reportWorkMetric({ workspaceId: "ws-a", workspacePath: pathB, sessionId: "s-b", metric: metric("b7-mixed", 1) });
    assert.equal(B7.ok, false, JSON.stringify(B7));
    assert.equal(B7.code, "METRIC_WORKSPACE_CONFLICT");
    assert.equal(B7.status, 409);
    assert.equal(engine.workMetrics().metrics.some((item) => item.key === "b7-mixed"), false, "B7 拒绝后不落盘");

    const B8 = engine.reportWorkMetric({ workspaceId: "ws-b", workspacePath: pathA, sessionId: "s-b", metric: metric("b8-mixed", 1) });
    assert.equal(B8.ok, false, JSON.stringify(B8));
    assert.equal(B8.code, "METRIC_WORKSPACE_CONFLICT");
    assert.equal(B8.status, 409);
    assert.equal(engine.workMetrics().metrics.some((item) => item.key === "b8-mixed"), false, "B8 拒绝后不落盘");

    const unknown = engine.reportWorkMetric({ workspaceId: "ws-b", workspacePath: join(tmp.dir, "unknown"), sessionId: "s-b", metric: metric("unknown-path", 1) });
    assert.equal(unknown.ok, false, JSON.stringify(unknown));
    assert.equal(unknown.code, "METRIC_WORKSPACE_UNRESOLVED");
    assert.equal(unknown.status, 422);
    assert.equal(engine.workMetrics().metrics.some((item) => item.key === "unknown-path"), false, "未知路径锚点拒绝后不落盘");

    // B1：B primary 试图写 A 仍 403。
    const B1 = engine.reportWorkMetric({ workspaceId: "ws-a", workspacePath: pathA, sessionId: "s-b", metric: metric("foreign", 1) });
    assert.equal(B1.ok, false);
    assert.equal(B1.code, "METRIC_OWNER_REQUIRED");
    assert.equal(B1.status, 403);

    // B3：单锚点精确 workspaceId 保持可用。
    assert.equal(engine.reportWorkMetric({ workspaceId: "ws-a", sessionId: "s-a", metric: metric("exact-id", 2) }).ok, true);
    // B4：单锚点为路径（primary 以路径登记、campaign 以 native id）保持可用。
    const B4 = engine.reportWorkMetric({ workspaceId: pathD, workspacePath: pathD, sessionId: "s-d", metric: metric("path-anchor", 3) });
    assert.equal(B4.ok, true, JSON.stringify(B4));
    assert.equal(B4.metric.workspaceId, pathD);
    // B5：ID+路径别名锚点保持可用。
    const B5 = engine.reportWorkMetric({ workspaceId: "ws-c", workspacePath: pathC, sessionId: "s-c", metric: metric("alias-anchor", 4) });
    assert.equal(B5.ok, true, JSON.stringify(B5));
    assert.equal(B5.metric.workspaceId, "ws-c");
    // B6：同一路径映射两个 primary 仍歧义拒绝，不落盘。
    const B6 = engine.reportWorkMetric({ workspaceId: "ws-m1", workspacePath: pathM, sessionId: "s-m", metric: metric("ambiguous", 5) });
    assert.equal(B6.ok, false, JSON.stringify(B6));
    assert.equal(B6.code, "METRIC_OWNER_AMBIGUOUS");
    assert.equal(B6.status, 409);
    assert.equal(engine.workMetrics().metrics.some((item) => item.workspaceId === "ws-m1" || item.workspaceId === "ws-m2"), false, "歧义身份不落盘");

    assert.equal(engine.saveProjectSeed({ workspaceId: "ws-a", sessionId: "s-a", seed: { goal: "同区种子仍可写" } }).ok, true);
    assert.equal(engine.reportWorkMetric({ workspaceId: "ws-a", sessionId: "s-a", metric: metric("exact-id", 6) }).ok, true);
  } finally {
    tmp.cleanup();
  }
});
