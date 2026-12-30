import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createClusterTools } from "../lib/tools.js";
import { roleRule } from "../lib/role-rules.js";
import { makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

const AT = "2026-12-22T05:00:00.000Z";

// P2-2 回归：501 文案只说明当前无法保存、本次未落盘、勿另建真相源；
// 不得出现内部引擎方法名，也不得出现“待保存能力可用后再提交”这类等待式指示。
const INTERNAL_ENGINE_METHODS = /saveProjectSeed|workMetrics|reportWorkMetric|createPlanHost|startWorkPlan/;
const WAITING_NEXT_STEP = /(?:待|等)[^。；\n]{0,24}再|保存能力可用后|等引擎提供|等引擎接通|引擎尚未提供|能力可用后再/;

function assertNoInternalOrWaiting(text, label) {
  assert.doesNotMatch(text, INTERNAL_ENGINE_METHODS, `${label}：不得暴露内部引擎方法名`);
  assert.doesNotMatch(text, WAITING_NEXT_STEP, `${label}：不得给出等待式指示`);
}

function reportCampaign(id, workspaceId, workspacePath) {
  return {
    id, title: id, objective: "项目卡片 report 测试", status: "running", stage: "S2",
    workspaceId, workspace: { id: workspaceId, path: workspacePath },
    createdAt: AT, updatedAt: AT, nodes: [], units: [], reports: [], events: [], policy: {},
    supervisor: null,
  };
}

function seedPayload() {
  return {
    name: "样本验证项目",
    goal: "交付可复核的样本验证",
    doneWhen: "20 份实证通过独立复核",
    stage: "S2",
    northStar: {
      key: "confirmed", label: "确认样本", value: 3, unit: "份", asOf: AT, evidence: "work/northstar.md",
    },
    funnel: {
      title: "验证漏斗", asOf: AT, evidence: "work/funnel.md",
      stages: [
        { key: "candidate", label: "候选", value: 12 },
        { key: "confirmed", label: "确认", value: 3 },
        { key: "paid", label: "签收", value: 0 },
      ],
    },
    outcomeMetrics: [
      { key: "candidate", label: "候选", value: 12, unit: "个", asOf: AT, evidence: "work/candidate.md" },
      { key: "confirmed", label: "确认", value: 3, unit: "个", asOf: AT, evidence: "work/confirmed.md" },
    ],
    finalResult: {
      goalReached: false,
      outcomeMetrics: [{ key: "confirmed", label: "确认", value: 3, unit: "份", asOf: AT, evidence: "work/confirmed.md" }],
      evidence: ["work/final.md"],
      residualRisks: ["样本仍少"],
      summary: "尚未收口",
      nextAction: { owner: "agent", verb: "continue", text: "继续推进" },
    },
    humanDecisions: [{ kind: "human_decision", id: "d-1", text: "是否扩大样本" }],
    reports: [
      { id: "r-1", kind: "progress", text: "两份实证已复核", at: AT, source: "cluster_task.report", reporterRole: "projectOwner" },
    ],
  };
}

function makeOwnerWorld({ withSeed = true } = {}) {
  const tmp = withTempDir("project-card-report-");
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  const pathA = join(tmp.dir, "ws-a");
  mkdirSync(pathA, { recursive: true });
  store.saveCampaign(reportCampaign("c-a", "ws-a", pathA));
  assert.equal(engine.claimProjectOwner({ workspaceId: "ws-a", sessionId: "s-owner-a", agentName: "负责人甲" }).ok, true);
  if (withSeed) {
    const saved = engine.saveProjectSeed({ workspaceId: "ws-a", sessionId: "s-owner-a", seed: seedPayload() });
    assert.equal(saved.ok, true, JSON.stringify(saved));
  }
  const tool = createClusterTools({ engine, version: "test" }).find((entry) => entry.name === "cluster_task");
  const execA = { agent: { id: "s-owner-a", cwd: pathA } };
  const project = (workspaceId = "ws-a") => engine.workMetrics().projects.find((item) => item.workspaceId === workspaceId);
  return { tmp, engine, store, tool, execA, pathA, project };
}

test("cluster_task report：项目负责人可只更新 northStar 或 funnel，其余项目种子字段保留", async () => {
  const world = makeOwnerWorld();
  try {
    const { tool, execA, engine, project } = world;
    const baseline = project();
    assert.ok(baseline, "项目种子初始存在");
    const before = JSON.stringify(baseline);

    const onlyNorthStar = await tool.execute({
      action: "report",
      northStar: { key: "confirmed", label: "确认样本", value: "7", unit: "份", asOf: AT, evidence: "work/northstar-v2.md" },
    }, execA);
    assert.equal(onlyNorthStar.ok, true, JSON.stringify(onlyNorthStar));
    assert.deepEqual(onlyNorthStar.updatedFields, ["northStar"]);
    assert.equal(onlyNorthStar.workspaceId, "ws-a");
    assert.equal(onlyNorthStar.northStar.value, "7");
    assert.equal(onlyNorthStar.northStar.evidence, "work/northstar-v2.md");
    assert.equal(onlyNorthStar.funnel.title, "验证漏斗", "回执展示当前 funnel 摘要");
    assert.match(onlyNorthStar.text, /已更新项目卡片字段 northStar/);
    assert.match(onlyNorthStar.text, /确认样本=7 份/);
    assert.match(onlyNorthStar.text, /验证漏斗：候选=12 → 确认=3 → 签收=0/);
    let saved = project();
    assert.deepEqual(saved.northStar, onlyNorthStar.northStar);
    assert.deepEqual(saved.funnel, baseline.funnel, "只给 northStar 不清空 funnel");
    for (const field of ["name", "goal", "doneWhen", "stage", "finalResult", "humanDecisions", "reports", "outcomeMetrics"]) {
      assert.deepEqual(saved[field], baseline[field], `只给 northStar 保留 ${field}`);
    }

    const onlyFunnel = await tool.execute({
      action: "report",
      funnel: {
        title: "验证漏斗", asOf: AT, evidence: "work/funnel-v2.md",
        stages: [{ label: "候选", value: 20 }, { key: "confirmed", value: 0 }],
      },
    }, execA);
    assert.equal(onlyFunnel.ok, true, JSON.stringify(onlyFunnel));
    assert.deepEqual(onlyFunnel.updatedFields, ["funnel"]);
    assert.equal(onlyFunnel.funnel.title, "验证漏斗");
    assert.equal(onlyFunnel.funnel.stages.length, 2);
    assert.equal(onlyFunnel.funnel.stages[0].value, 20);
    assert.equal(onlyFunnel.funnel.stages[1].value, 0);
    assert.equal(onlyFunnel.northStar.value, "7", "回执展示当前 northStar 摘要");
    assert.match(onlyFunnel.text, /已更新项目卡片字段 funnel/);
    saved = project();
    assert.deepEqual(saved.funnel, onlyFunnel.funnel);
    assert.deepEqual(saved.northStar, onlyNorthStar.northStar, "只给 funnel 不清空 northStar");
    for (const field of ["name", "goal", "doneWhen", "stage", "finalResult", "humanDecisions", "reports", "outcomeMetrics"]) {
      assert.deepEqual(saved[field], baseline[field], `只给 funnel 保留 ${field}`);
    }

    const both = await tool.execute({
      action: "report",
      northStar: "有效样本数",
      funnel: [{ label: "候选", value: 20 }, { label: "确认", value: null }, { label: "文本值", value: "3" }],
    }, execA);
    assert.equal(both.ok, true, JSON.stringify(both));
    assert.deepEqual(both.updatedFields, ["northStar", "funnel"]);
    assert.equal(both.northStar.label, "有效样本数");
    assert.equal(both.northStar.value, null);
    assert.equal(both.funnel.stages[0].value, 20);
    assert.equal(both.funnel.stages[1].value, null);
    assert.equal(both.funnel.stages[2].value, "3");
    saved = project();
    assert.equal(saved.northStar.label, "有效样本数");
    assert.equal(saved.funnel.stages.length, 3);
    assert.equal(saved.name, baseline.name);
    assert.equal(saved.goal, baseline.goal);
    assert.notEqual(JSON.stringify(saved), before);
  } finally {
    world.tmp.cleanup();
  }
});

test("cluster_task report：无既有项目种子时可首次创建 northStar、funnel 或二者同报并回读", async () => {
  const cases = [
    {
      name: "首次 northStar",
      args: { action: "report", northStar: { key: "confirmed", label: "确认样本", value: 3, unit: "份", asOf: AT, evidence: "work/northstar.md" } },
      expect: (result, saved) => {
        assert.deepEqual(result.updatedFields, ["northStar"]);
        assert.equal(result.northStar.label, "确认样本");
        assert.equal(result.funnel, null);
        assert.equal(saved.northStar.value, 3);
        assert.equal(saved.funnel, null);
      },
    },
    {
      name: "首次 funnel",
      args: { action: "report", funnel: { title: "验证漏斗", asOf: AT, evidence: "work/funnel.md", stages: [{ label: "候选", value: 12 }, { label: "确认", value: 3 }] } },
      expect: (result, saved) => {
        assert.deepEqual(result.updatedFields, ["funnel"]);
        assert.equal(result.funnel.title, "验证漏斗");
        assert.equal(result.northStar, null);
        assert.equal(saved.northStar, null);
        assert.equal(saved.funnel.stages.length, 2);
      },
    },
    {
      name: "首次二者同报",
      args: { action: "report", northStar: "有效样本数", funnel: [{ label: "候选", value: 20 }, { label: "确认", value: null }] },
      expect: (result, saved) => {
        assert.deepEqual(result.updatedFields, ["northStar", "funnel"]);
        assert.equal(result.northStar.label, "有效样本数");
        assert.equal(result.funnel.stages[0].value, 20);
        assert.equal(saved.northStar.label, "有效样本数");
        assert.equal(saved.funnel.stages[1].value, null);
      },
    },
  ];
  for (const scenario of cases) {
    const world = makeOwnerWorld({ withSeed: false });
    try {
      const { tool, execA, engine, project } = world;
      assert.equal(engine.workMetrics().projects.length, 0, `${scenario.name}：初始没有项目种子`);
      const result = await tool.execute(scenario.args, execA);
      assert.equal(result.ok, true, `${scenario.name}：${JSON.stringify(result)}`);
      assert.equal(result.workspaceId, "ws-a");
      assert.match(result.text, /首次创建项目卡片种子并写入字段/);
      assert.match(result.text, /未提供的种子字段与已有指标保持原值/);
      assert.match(result.nextAction.text, /核对本次成功回执给出的当前 northStars\/funnel/);
      assert.equal(/项目首页|工作台/.test(result.nextAction.text), false, "回执不得把只读工作台说成 agent 入口");
      const saved = project();
      assert.ok(saved, `${scenario.name}：首次上报后项目卡片可回读`);
      scenario.expect(result, saved);
    } finally {
      world.tmp.cleanup();
    }
  }
});

test("cluster_task report：首次创建项目种子保留已有指标，后续局部合并保留种子与指标", async () => {
  const world = makeOwnerWorld({ withSeed: false });
  try {
    const { tool, execA, engine, project } = world;
    const metric = await engine.reportWorkMetric({
      workspaceId: "ws-a", sessionId: "s-owner-a",
      metric: { key: "done", label: "完成项", value: 2, unit: "项", asOf: AT, evidence: "work/done.json" },
    });
    assert.equal(metric.ok, true, JSON.stringify(metric));
    assert.equal(project().northStar, undefined);

    const first = await tool.execute({
      action: "report",
      northStar: { key: "confirmed", label: "确认样本", value: 3, evidence: "work/northstar.md" },
    }, execA);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.match(first.text, /首次创建项目卡片种子并写入字段 northStar/);
    let saved = project();
    assert.equal(saved.northStar.label, "确认样本");
    assert.deepEqual(saved.outcomeMetrics, [{ ...metric.metric, workspaceId: "ws-a" }], "首次写入种子保留已有指标");

    const second = await tool.execute({
      action: "report",
      funnel: [{ label: "候选", value: 12 }, { label: "确认", value: 3 }],
    }, execA);
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.match(second.text, /已更新项目卡片字段 funnel/);
    saved = project();
    assert.equal(saved.northStar.label, "确认样本", "后续漏斗上报不清空已有 northStar");
    assert.equal(saved.funnel.stages.length, 2);
    assert.deepEqual(saved.outcomeMetrics, [{ ...metric.metric, workspaceId: "ws-a" }], "后续项目卡上报保留已有指标");
  } finally {
    world.tmp.cleanup();
  }
});

test("cluster_task report：多个在岗 primary 项目卡片身份或非 primary 均拒绝且不落盘", async () => {
  const ambiguous = makeOwnerWorld({ withSeed: false });
  try {
    const { tool, execA, engine, store, pathA, project } = ambiguous;
    store.saveCampaign(reportCampaign("c-a2", "ws-a2", pathA));
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-a2", sessionId: "s-owner-a", agentName: "负责人甲" }).ok, true);
    const result = await tool.execute({ action: "report", northStar: { label: "歧义" } }, execA);
    assert.equal(result.ok, false);
    assert.equal(result.status, 409);
    assert.equal(result.code, "PROJECT_CARD_AMBIGUOUS");
    assert.equal(engine.workMetrics().projects.length, 0);
    assert.equal(project(), undefined);
  } finally {
    ambiguous.tmp.cleanup();
  }

  const temp = makeOwnerWorld({ withSeed: false });
  try {
    const { tool, engine, pathA, project } = temp;
    const created = engine.projectOwners.createTemp({ workspaceId: "ws-a", sessionId: "s-temp-a" });
    assert.equal(created.created, true);
    const result = await tool.execute(
      { action: "report", northStar: { label: "非 primary 写入" } },
      { agent: { id: "s-temp-a", cwd: pathA } },
    );
    assert.equal(result.ok, false);
    assert.equal(result.status, 403);
    assert.equal(result.code, "TASK_PROJECT_OWNER_REQUIRED");
    assert.equal(engine.workMetrics().projects.length, 0);
    assert.equal(project(), undefined);
  } finally {
    temp.tmp.cleanup();
  }
});

test("cluster_task report：无既有任务行时，按工作区路径在岗的 primary 仍可首次创建项目卡种子", async () => {
  const tmp = withTempDir("project-card-fresh-workspace-");
  try {
    const { engine } = makeEngine(tmp.dir, makeRunner());
    const pathA = join(tmp.dir, "ws-fresh");
    mkdirSync(pathA, { recursive: true });
    assert.equal(engine.claimProjectOwner({ workspaceId: pathA, sessionId: "s-owner-fresh", agentName: "新项目负责人" }).ok, true);
    const tool = createClusterTools({ engine, version: "test" }).find((entry) => entry.name === "cluster_task");
    const result = await tool.execute(
      { action: "report", northStar: { key: "confirmed", label: "确认样本", value: 1, evidence: "work/northstar.md" } },
      { agent: { id: "s-owner-fresh", cwd: pathA } },
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.workspaceId, pathA);
    assert.match(result.text, /首次创建项目卡片种子/);
    const saved = engine.workMetrics().projects.find((item) => item.workspaceId === pathA);
    assert.equal(saved.northStar.label, "确认样本");
    assert.equal(saved.funnel, null);
  } finally {
    tmp.cleanup();
  }
});

test("cluster_task report：当前工作区命中多张项目卡片时 409 不猜目标且不落盘", async () => {
  const world = makeOwnerWorld();
  try {
    const { engine, store, tool, pathA, project } = world;
    store.saveCampaign(reportCampaign("c-b", "ws-b", pathA));
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-b", sessionId: "s-owner-b", agentName: "负责人乙" }).ok, true);
    assert.equal(engine.saveProjectSeed({
      workspaceId: "ws-b", sessionId: "s-owner-b",
      seed: { ...seedPayload(), name: "乙项目", northStar: { label: "乙北极星", value: 1 } },
    }).ok, true);
    const beforeA = JSON.stringify(project("ws-a"));
    const beforeB = JSON.stringify(project("ws-b"));
    const result = await tool.execute(
      { action: "report", northStar: { label: "多卡歧义" } },
      { agent: { id: "s-owner-a", cwd: pathA } },
    );
    assert.equal(result.ok, false);
    assert.equal(result.status, 409);
    assert.equal(result.code, "PROJECT_CARD_AMBIGUOUS");
    assert.equal(JSON.stringify(project("ws-a")), beforeA);
    assert.equal(JSON.stringify(project("ws-b")), beforeB);
  } finally {
    world.tmp.cleanup();
  }
});

test("cluster_task report：项目卡片更新仅本项目在岗 primary 可写，越区与非负责人不落盘", async () => {
  const world = makeOwnerWorld();
  try {
    const { tmp, engine, store, tool, execA, pathA, project } = world;
    const pathB = join(tmp.dir, "ws-b");
    const pathC = join(tmp.dir, "ws-c");
    mkdirSync(pathB, { recursive: true });
    mkdirSync(pathC, { recursive: true });
    store.saveCampaign(reportCampaign("c-b", "ws-b", pathB));
    store.saveCampaign(reportCampaign("c-c", "ws-c", pathC));
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-b", sessionId: "s-owner-b", agentName: "负责人乙" }).ok, true);
    const seedB = { ...seedPayload(), name: "乙项目", northStar: { label: "乙北极星", value: 1 } };
    assert.equal(engine.saveProjectSeed({ workspaceId: "ws-b", sessionId: "s-owner-b", seed: seedB }).ok, true);
    const beforeA = JSON.stringify(project("ws-a"));
    const beforeB = JSON.stringify(project("ws-b"));

    const noProject = await tool.execute({ action: "report", northStar: { label: "无人项目" } }, { agent: { id: "s-owner-a", cwd: pathC } });
    assert.equal(noProject.ok, false);
    assert.equal(noProject.status, 403);
    assert.equal(noProject.code, "TASK_PROJECT_OWNER_REQUIRED");
    assert.equal(project("ws-c"), undefined);

    engine.runner.sessionRole = (sid) => sid === "s-ver"
      ? { role: "verifier", nodeId: "n-ver", attemptId: "a-ver", campaignId: "c-a" }
      : null;
    const verifier = await tool.execute({ action: "report", northStar: { label: "越权" } }, { agent: { id: "s-ver", cwd: pathA } });
    assert.equal(verifier.ok, false);
    assert.equal(verifier.status, 403);
    assert.equal(verifier.code, "TASK_ROLE_ACTION_FORBIDDEN");
    assert.match(verifier.error, /当前角色 verifier 不能执行 cluster_task action=report/);
    assert.equal(JSON.stringify(project("ws-a")), beforeA);

    engine.runner.sessionRole = (sid) => sid === "s-leader" ? { role: "leader" } : null;
    const leader = await tool.execute({ action: "report", northStar: { label: "Leader 越权" } }, { agent: { id: "s-leader", cwd: pathA } });
    assert.equal(leader.ok, false);
    assert.equal(leader.status, 403);
    assert.equal(leader.code, "TASK_REPORT_PROJECT_OWNER_ONLY");
    assert.equal(JSON.stringify(project("ws-a")), beforeA);

    engine.runner.sessionRole = () => null;
    const wrongOwner = await tool.execute({ action: "report", northStar: { label: "乙改甲" } }, { agent: { id: "s-owner-b", cwd: pathA } });
    assert.equal(wrongOwner.ok, false);
    assert.equal(wrongOwner.status, 403);
    assert.equal(wrongOwner.code, "TASK_PROJECT_OWNER_REQUIRED");
    assert.equal(JSON.stringify(project("ws-a")), beforeA);

    const inputWorkspace = await tool.execute({
      action: "report", workspaceId: "ws-a", northStar: { label: "借参数跨区" },
    }, { agent: { id: "s-owner-b", cwd: pathB } });
    assert.equal(inputWorkspace.ok, false);
    assert.equal(inputWorkspace.status, 422);
    assert.equal(JSON.stringify(project("ws-a")), beforeA);
    assert.equal(JSON.stringify(project("ws-b")), beforeB);

    const seedBypass = await tool.execute({
      action: "report", northStar: { label: "借种子字段" }, goal: "篡改目标",
    }, { agent: { id: "s-owner-a", cwd: pathA } });
    assert.equal(seedBypass.ok, false);
    assert.equal(seedBypass.status, 422);
    assert.equal(seedBypass.code, "TASK_REPORT_PAYLOAD_CONFLICT");
    assert.equal(JSON.stringify(project("ws-a")), beforeA);

    const ownB = await tool.execute({ action: "report", northStar: { label: "乙北极星更新", value: 2 } }, { agent: { id: "s-owner-b", cwd: pathB } });
    assert.equal(ownB.ok, true, JSON.stringify(ownB));
    assert.equal(ownB.workspaceId, "ws-b");
    assert.equal(project("ws-b").northStar.label, "乙北极星更新");
    assert.equal(JSON.stringify(project("ws-a")), beforeA, "乙只改自己的项目");
  } finally {
    world.tmp.cleanup();
  }
});

test("cluster_task report：无项目负责人的工作区不能写 northStar/funnel", async () => {
  const tmp = withTempDir("project-card-no-owner-");
  try {
    const { engine, store } = makeEngine(tmp.dir, makeRunner());
    store.saveCampaign(reportCampaign("c-none", "ws-none", tmp.dir));
    const tool = createClusterTools({ engine, version: "test" }).find((entry) => entry.name === "cluster_task");
    const result = await tool.execute({ action: "report", northStar: { label: "无主项目" } }, { agent: { id: "s-nobody", cwd: tmp.dir } });
    assert.equal(result.ok, false);
    assert.equal(result.status, 403);
    assert.equal(engine.workMetrics().projects.length, 0);
    assert.equal(engine.store.getCampaign("c-none").reports.length, 0);
  } finally {
    tmp.cleanup();
  }
});

test("cluster_task report：非法 northStar/funnel 形状 422，整次不写也不静默截断", async () => {
  const world = makeOwnerWorld();
  try {
    const { tool, execA, project } = world;
    const before = JSON.stringify(project());
    const invalid = [
      ["空漏斗", { action: "report", funnel: { stages: [] } }],
      ["非数组 stages", { action: "report", funnel: { stages: "candidate" } }],
      ["顶层字符串", { action: "report", funnel: "candidate" }],
      ["值布尔", { action: "report", funnel: [{ label: "候选", value: true }] }],
      ["层缺名称", { action: "report", funnel: [{ value: 2 }] }],
      ["超过 12 层", { action: "report", funnel: Array.from({ length: 13 }, (_, i) => ({ label: `层${i}`, value: i })) }],
      ["未知 stage 字段", { action: "report", funnel: [{ label: "候选", count: 2 }] }],
      ["空 is null", { action: "report", northStar: null }],
      ["northStar 值布尔", { action: "report", northStar: { label: "确认", value: false } }],
      ["northStar 无 label", { action: "report", northStar: { value: 1 } }],
      ["northStar 未知字段", { action: "report", northStar: { label: "确认", extra: 1 } }],
      ["northStar 空字符串", { action: "report", northStar: "   " }],
      ["northStar 坏时间", { action: "report", northStar: { label: "确认", asOf: "不是时间" } }],
      ["同次一个合法一个非法", { action: "report", northStar: { label: "合法" }, funnel: { stages: [{ label: "层", value: true }] } }],
    ];
    for (const [name, args] of invalid) {
      const result = await tool.execute(args, execA);
      assert.equal(result.ok, false, `${name} 应被拒`);
      assert.equal(result.status, 422, `${name} 应 422：${JSON.stringify(result)}`);
      assert.equal(result.code, "TASK_REPORT_INVALID", `${name} 应报形状错误`);
      assert.match(result.text, /northStar|funnel|项目卡片/);
      assert.equal(JSON.stringify(project()), before, `${name} 不应落盘`);
    }
    assert.equal(engineReports(world, "c-a").length, 0, "项目卡片形状失败不走文字报告分支");
  } finally {
    world.tmp.cleanup();
  }
});

function engineReports(world, campaignId) {
  return world.store.getCampaign(campaignId).reports || [];
}

test("cluster_task report：northStar/funnel 与 metric/text/team 或种子字段混传 422 冲突且不写", async () => {
  const world = makeOwnerWorld();
  try {
    const { tool, execA, project } = world;
    const before = JSON.stringify(project());
    const cases = [
      ["northStar+metric", { action: "report", northStar: { label: "新" }, metric: { key: "done", label: "完成", value: 1, evidence: "work/e.md" } }],
      ["northStar+平铺指标", { action: "report", northStar: { label: "新" }, key: "done", label: "完成", value: 1, evidence: "work/e.md" }],
      ["northStar+kind/text", { action: "report", northStar: { label: "新" }, kind: "progress", text: "文字" }],
      ["funnel+text", { action: "report", funnel: [{ label: "层" }], text: "文字" }],
      ["northStar+evidence", { action: "report", northStar: { label: "新" }, evidence: "work/e.md" }],
      ["northStar+teamId", { action: "report", northStar: { label: "新" }, teamId: "team-x" }],
      ["funnel+goal", { action: "report", funnel: [{ label: "层" }], goal: "改目标" }],
      ["northStar+outcomeMetrics", { action: "report", northStar: { label: "新" }, outcomeMetrics: [] }],
      ["northStar+seed", { action: "report", northStar: { label: "新" }, seed: { goal: "改" } }],
      ["northStar+name", { action: "report", northStar: { label: "新" }, name: "改项目名" }],
      ["funnel+reports", { action: "report", funnel: [{ label: "层" }], reports: [] }],
    ];
    for (const [name, args] of cases) {
      const result = await tool.execute(args, execA);
      assert.equal(result.ok, false, `${name} 应被拒`);
      assert.equal(result.status, 422, `${name} 应 422：${JSON.stringify(result)}`);
      assert.equal(result.code, "TASK_REPORT_PAYLOAD_CONFLICT", `${name} 应报冲突`);
      assert.equal(JSON.stringify(project()), before, `${name} 不落盘`);
    }
    assert.equal(engineReports(world, "c-a").length, 0, "冲突载荷不能暗中落成文字报告");

    const metricOnly = await tool.execute({
      action: "report",
      metric: { key: "done", label: "完成项", value: 2, unit: "项", asOf: AT, evidence: "work/done.json" },
    }, execA);
    assert.equal(metricOnly.ok, true, JSON.stringify(metricOnly));
    assert.equal(metricOnly.metric.key, "done");
    assert.equal(project().northStar.label, "确认样本", "既有 metric 报告不改项目种子");
    assert.equal(project().name, "样本验证项目");
  } finally {
    world.tmp.cleanup();
  }
});

test("cluster_task report：引擎未提供 saveProjectSeed 时 501，不假装已保存", async () => {
  const world = makeOwnerWorld();
  try {
    const { engine, tool, execA } = world;
    engine.saveProjectSeed = undefined;
    const result = await tool.execute({ action: "report", northStar: { label: "新北极星" } }, execA);
    assert.equal(result.ok, false);
    assert.equal(result.status, 501);
    assert.equal(result.code, "PROJECT_SEED_UNAVAILABLE");
    assert.match(result.text, /未保存/);
    assert.doesNotMatch(result.text, /已更新项目卡片/);
    assertNoInternalOrWaiting(`${result.error}\n${result.nextAction?.text || ""}`, "501 项目卡写入不可用");
    assert.match(`${result.error}\n${result.nextAction?.text || ""}`, /当前环境无法保存/);
    assert.match(`${result.error}\n${result.nextAction?.text || ""}`, /未落盘|未保存/);
    assert.match(`${result.error}\n${result.nextAction?.text || ""}`, /不要写本地|不要.*另建真相源/);
  } finally {
    world.tmp.cleanup();
  }
});

test("cluster_task report：引擎未提供项目卡读取时 501，不暴露内部方法名或另建真相源指示", async () => {
  const world = makeOwnerWorld();
  try {
    const { engine, tool, execA, project } = world;
    const originalWorkMetrics = engine.workMetrics;
    const before = JSON.stringify(project());
    engine.workMetrics = undefined;
    const result = await tool.execute({ action: "report", northStar: { label: "新北极星" } }, execA);
    assert.equal(result.ok, false);
    assert.equal(result.status, 501);
    assert.equal(result.code, "PROJECT_CARD_READ_UNAVAILABLE");
    assertNoInternalOrWaiting(`${result.error}\n${result.nextAction?.text || ""}\n${result.text}`, "501 项目卡读取不可用");
    assert.match(result.text, /未保存/);
    engine.workMetrics = originalWorkMetrics;
    assert.equal(JSON.stringify(project()), before);
  } finally {
    world.tmp.cleanup();
  }
});

test("cluster_task report：引擎未提供指标写入时 501，不暴露内部方法名或等待式指示", async () => {
  const world = makeOwnerWorld();
  try {
    const { engine, tool, execA } = world;
    engine.reportWorkMetric = undefined;
    const result = await tool.execute({
      action: "report",
      metric: { key: "done", label: "完成项", value: 2, unit: "项", asOf: AT, evidence: "work/done.json" },
    }, execA);
    assert.equal(result.ok, false);
    assert.equal(result.status, 501);
    assert.equal(result.code, "METRICS_UNAVAILABLE");
    assertNoInternalOrWaiting(`${result.error}\n${result.nextAction?.text || ""}`, "501 项目指标写入不可用");
    assert.match(`${result.error}\n${result.nextAction?.text || ""}`, /当前环境无法保存/);
    assert.match(`${result.error}\n${result.nextAction?.text || ""}`, /未落盘|未保存/);
    assert.match(`${result.error}\n${result.nextAction?.text || ""}`, /不要写本地|不要.*另建真相源/);
  } finally {
    world.tmp.cleanup();
  }
});

test("cluster_task report：引擎返回失败回执时原样失败，不宣告保存成功", async () => {
  const world = makeOwnerWorld();
  try {
    const { engine, tool, execA, project } = world;
    const before = JSON.stringify(project());
    engine.saveProjectSeed = () => ({ ok: false, status: 503, code: "PROJECT_SEED_PERSIST_FAILED", error: "项目种子落盘失败；本次未保存。" });
    const result = await tool.execute({ action: "report", funnel: [{ label: "候选", value: 3 }] }, execA);
    assert.equal(result.ok, false);
    assert.equal(result.status, 503);
    assert.equal(result.code, "PROJECT_SEED_PERSIST_FAILED");
    assert.equal(result.updatedFields, undefined);
    assert.equal(JSON.stringify(project()), before);
  } finally {
    world.tmp.cleanup();
  }
});

test("cluster_task view：项目指标只读当前工作区，A 无指标不回落 B；各可 view 角色一致", async () => {
  const tmp = withTempDir("view-metrics-isolation-");
  try {
    const { engine, store } = makeEngine(tmp.dir, makeRunner());
    const pathA = join(tmp.dir, "ws-a");
    const pathB = join(tmp.dir, "ws-b");
    mkdirSync(pathA, { recursive: true });
    mkdirSync(pathB, { recursive: true });
    const campaignA = reportCampaign("c-a", "ws-a", pathA);
    campaignA.workQueue = { order: [], items: {}, claims: {}, revision: 0, createdAt: AT, updatedAt: AT };
    store.saveCampaign(campaignA);
    store.saveCampaign(reportCampaign("c-b", "ws-b", pathB));
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-a", sessionId: "s-owner-a", agentName: "负责人甲" }).ok, true);
    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-b", sessionId: "s-owner-b", agentName: "负责人乙" }).ok, true);
    const reportedB = engine.reportWorkMetric({
      workspaceId: "ws-b", sessionId: "s-owner-b",
      metric: { key: "secret-b", label: "乙私有指标", value: 9, unit: "项", asOf: AT, evidence: "work/secret-b.json" },
    });
    assert.equal(reportedB.ok, true, JSON.stringify(reportedB));
    const tool = createClusterTools({ engine, version: "test" }).find((entry) => entry.name === "cluster_task");
    const execA = { agent: { id: "s-owner-a", cwd: pathA } };

    const ownerView = await tool.execute({ action: "view", taskId: "c-a" }, execA);
    assert.equal(ownerView.ok, true, JSON.stringify(ownerView));
    assert.deepEqual(ownerView.metrics, [], "甲区当前无指标，不得回退展示乙区指标");

    const viewRoles = ["worker", "verifier", "reduce", "supervisor", "auditor"].filter((role) => roleRule(role)?.task.includes("view"));
    assert.deepEqual(viewRoles, ["reduce", "supervisor", "auditor"], "可 view 角色必须与 ROLE_RULES 一致");
    engine.runner.sessionRole = (sid) => sid === "s-verifier"
      ? { role: "verifier", nodeId: "n-verifier", attemptId: "a-verifier", campaignId: "c-a" }
      : null;
    const verifierView = await tool.execute({ action: "view", taskId: "c-a" }, { agent: { id: "s-verifier", cwd: pathA } });
    assert.equal(verifierView.ok, false);
    assert.equal(verifierView.status, 403);
    assert.equal(verifierView.code, "TASK_ROLE_ACTION_FORBIDDEN");
    for (const role of viewRoles) {
      engine.runner.sessionRole = (sid) => sid === `s-${role}`
        ? { role, nodeId: `n-${role}`, attemptId: `a-${role}`, campaignId: "c-a" }
        : null;
      const viewed = await tool.execute({ action: "view", taskId: "c-a" }, { agent: { id: `s-${role}`, cwd: pathA } });
      assert.equal(viewed.ok, true, `${role} 可 view：${JSON.stringify(viewed)}`);
      assert.deepEqual(viewed.metrics, [], `${role} 不能读到乙区指标`);
    }

    const leaderTeam = {
      id: "team-a", name: "甲队", status: "active", workspaceId: "ws-a", workspacePath: pathA,
      maxWorkers: 1, leader: { sessionId: "s-leader" }, assignments: [],
    };
    engine.teamForLeaderSession = (sid) => (sid === "s-leader" ? leaderTeam : null);
    const leaderView = await tool.execute({ action: "view", taskId: "c-a" }, { agent: { id: "s-leader", cwd: pathA } });
    assert.equal(leaderView.ok, true, JSON.stringify(leaderView));
    assert.deepEqual(leaderView.metrics, [], "Leader 同样不能读到乙区指标");

    const pathMetric = engine.reportWorkMetric({
      workspaceId: pathA, sessionId: "s-owner-a",
      metric: { key: "a-only", label: "甲指标", value: 3, unit: "项", asOf: AT, evidence: "work/a.json" },
    });
    assert.equal(pathMetric.ok, true, JSON.stringify(pathMetric));
    assert.equal(pathMetric.metric.workspaceId, pathA, "指标按路径别名存储");
    const afterA = await tool.execute({ action: "view", taskId: "c-a" }, execA);
    assert.equal(afterA.ok, true, JSON.stringify(afterA));
    assert.deepEqual(afterA.metrics.map((item) => item.key), ["a-only"], "能识别路径别名且不混入乙区指标");

    // 旧数据缺 workspaceId / 归属未知：fail-closed 排除。
    engine.projectMetrics.projects[pathA].metrics.push(
      { key: "legacy-no-ws", label: "旧指标", value: 1, unit: "项", asOf: AT, evidence: "work/legacy.json" },
      { key: "unknown-owner", label: "未知归属", value: 2, unit: "项", asOf: AT, evidence: "work/unknown.json", workspaceId: "ws-unknown" },
    );
    const afterLegacy = await tool.execute({ action: "view", taskId: "c-a" }, execA);
    assert.equal(afterLegacy.ok, true, JSON.stringify(afterLegacy));
    assert.deepEqual(afterLegacy.metrics.map((item) => item.key), ["a-only"], "缺 workspaceId/未知归属的旧指标不展示");

    // 过滤后才截上限：乙区指标排在最前也不占甲区三个名额。
    const originalWorkMetrics = engine.workMetrics.bind(engine);
    engine.workMetrics = () => ({
      metrics: [
        { key: "b-first", label: "乙一", value: 1, unit: "项", workspaceId: "ws-b" },
        { key: "a-1", label: "甲一", value: 1, unit: "项", workspaceId: "ws-a" },
        { key: "a-2", label: "甲二", value: 2, unit: "项", workspaceId: "ws-a" },
        { key: "a-3", label: "甲三", value: 3, unit: "项", workspaceId: "ws-a" },
        { key: "a-4", label: "甲四", value: 4, unit: "项", workspaceId: "ws-a" },
      ],
      projects: [],
    });
    const capped = await tool.execute({ action: "view", taskId: "c-a" }, execA);
    engine.workMetrics = originalWorkMetrics;
    assert.equal(capped.ok, true, JSON.stringify(capped));
    assert.deepEqual(capped.metrics.map((item) => item.key), ["a-1", "a-2", "a-3"], "先过滤再取三项");
  } finally {
    tmp.cleanup();
  }
});

test("cluster_task 文本与回执一致性：report 角色/错误文案、成功 nextAction、teamId 说明、plan 501 非等待式", async () => {
  const world = makeOwnerWorld();
  try {
    const { engine, tool, execA, pathA } = world;

    const missingPayload = await tool.execute({ action: "report", metric: null }, execA);
    assert.equal(missingPayload.ok, false);
    assert.equal(missingPayload.status, 422);
    assert.equal(missingPayload.code, "TASK_REPORT_PAYLOAD_REQUIRED");
    assert.match(missingPayload.error, /项目负责人、常驻 Leader、reduce、supervisor、auditor/);
    assert.doesNotMatch(missingPayload.error, /report 需要 kind\/text（常驻 Leader）/);

    const otherRole = await tool.execute({ action: "list" }, { agent: { id: "s-other", cwd: pathA } });
    assert.equal(otherRole.ok, false);
    assert.equal(otherRole.status, 403);
    assert.equal(otherRole.code, "TASK_ROLE_FORBIDDEN");
    assert.match(otherRole.error, /项目负责人、常驻团队 Leader、受管 lead 节点、reduce、supervisor、auditor/);
    assert.doesNotMatch(otherRole.error, /只供项目负责人与常驻团队 Leader/);

    const metricOk = await tool.execute({
      action: "report",
      metric: { key: "m-a", label: "甲指标", value: 1, unit: "项", asOf: AT, evidence: "work/m.json" },
    }, execA);
    assert.equal(metricOk.ok, true, JSON.stringify(metricOk));
    assert.equal(metricOk.nextAction?.entry, undefined, "成功回执不再给出指向 list 的 entry");
    assert.match(metricOk.nextAction.text, /成功回执/);
    assert.match(metricOk.nextAction.text, /action=view/);
    assert.match(metricOk.nextAction.text, /最多展示三项/);
    const list = await tool.execute({ action: "list" }, execA);
    assert.equal(list.ok, true, JSON.stringify(list));
    assert.equal(Object.hasOwn(list, "metrics"), false, "list 不返回项目指标");

    const teamIdDescription = tool.parameters.properties.teamId.description;
    assert.match(teamIdDescription, /团队汇报仅招聘该团队的 sponsor 项目负责人会话可读/);

    engine.createPlanHost = undefined;
    const planUnavailable = await tool.execute({
      action: "plan", goal: "规划目标", doneWhen: "规划结项", teamId: "team-plan",
    }, execA);
    assert.equal(planUnavailable.ok, false);
    assert.equal(planUnavailable.status, 501);
    assert.equal(planUnavailable.code, "TASK_PLAN_UNAVAILABLE");
    const planText = `${planUnavailable.error}\n${planUnavailable.nextAction?.text || ""}`;
    assertNoInternalOrWaiting(planText, "plan 501");
    assert.doesNotMatch(planText, /引擎/, "不向 agent 暴露引擎内部状态");
    assert.match(planUnavailable.nextAction.text, /不要反复调用 plan/);
    assert.match(planUnavailable.nextAction.text, /action=start|items 工作池/);

    engine.startWorkPlan = undefined;
    const planIdUnavailable = await tool.execute({ action: "start", planId: "plan_x" }, execA);
    assert.equal(planIdUnavailable.ok, false);
    assert.equal(planIdUnavailable.status, 501);
    assert.equal(planIdUnavailable.code, "TASK_PLAN_UNAVAILABLE");
    const planIdText = `${planIdUnavailable.error}\n${planIdUnavailable.nextAction?.text || ""}`;
    assertNoInternalOrWaiting(planIdText, "start(planId) 501");
    assert.doesNotMatch(planIdText, /引擎/, "不向 agent 暴露引擎内部状态");
    assert.match(planIdUnavailable.nextAction.text, /不要反复调用 start\(planId\)/);
    assert.match(planIdUnavailable.nextAction.text, /action=start|items 工作池/);
  } finally {
    world.tmp.cleanup();
  }
});
