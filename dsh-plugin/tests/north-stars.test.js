import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createClusterTools } from "../lib/tools.js";
import { buildWorkProjection } from "../lib/work-projection.js";
import { workbenchView } from "../web/panel-model.js";
import { makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

const AT = "2026-12-22T05:00:00.000Z";

function reportCampaign(id, workspaceId, workspacePath) {
  return {
    id, title: id, objective: "项目卡片多目标测试", status: "running", stage: "S2",
    workspaceId, workspace: { id: workspaceId, path: workspacePath },
    createdAt: AT, updatedAt: AT, nodes: [], units: [], reports: [], events: [], policy: {},
    supervisor: null,
  };
}

function star(index, value = index) {
  return { key: `goal-${index}`, label: `目标${index}`, value, unit: "项", asOf: AT, evidence: `work/goal-${index}.md` };
}

function makeWorld({ seed = null } = {}) {
  const tmp = withTempDir("north-stars-");
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  const pathA = join(tmp.dir, "ws-a");
  mkdirSync(pathA, { recursive: true });
  store.saveCampaign(reportCampaign("c-a", "ws-a", pathA));
  assert.equal(engine.claimProjectOwner({ workspaceId: "ws-a", sessionId: "s-owner-a", agentName: "负责人甲" }).ok, true);
  if (seed) {
    const saved = engine.saveProjectSeed({ workspaceId: "ws-a", sessionId: "s-owner-a", seed });
    assert.equal(saved.ok, true, JSON.stringify(saved));
  }
  const tool = createClusterTools({ engine, version: "test" }).find((entry) => entry.name === "cluster_task");
  const execA = { agent: { id: "s-owner-a", cwd: pathA } };
  const project = () => engine.workMetrics().projects.find((item) => item.workspaceId === "ws-a");
  const savedSeed = () => JSON.parse(readFileSync(engine.workMetricsStatePath(), "utf8")).projects["ws-a"].seed;
  return { tmp, engine, store, tool, execA, pathA, project, savedSeed };
}

test("northStars：1 项与 5 项写入成功；6 项/空数组/非数组/空项拒绝且不保存；存储只写 canonical northStars", async () => {
  const world = makeWorld();
  try {
    const { tool, execA, project, savedSeed } = world;
    const schemaTool = createClusterTools({ engine: world.engine, version: "test" })
      .find((entry) => entry.name === "cluster_task");
    const schema = schemaTool.parameters.properties.northStars;
    assert.equal(schema.type, "array");
    assert.match(schema.description, /1\.\.5/);
    assert.equal(Object.hasOwn(schema, "minItems"), false, "宿主 schema 子集不支持 minItems，1..5 由运行期校验");
    assert.equal(Object.hasOwn(schema, "maxItems"), false, "宿主 schema 子集不支持 maxItems，1..5 由运行期校验");

    const one = await tool.execute({ action: "report", northStars: [star(1)] }, execA);
    assert.equal(one.ok, true, JSON.stringify(one));
    assert.deepEqual(one.updatedFields, ["northStars"]);
    assert.equal(one.northStars.length, 1);
    assert.equal(one.northStar.label, "目标1", "读取投影派生首项给旧读端");
    assert.equal(project().northStars.length, 1);

    const five = await tool.execute({ action: "report", northStars: [1, 2, 3, 4, 5].map((i) => star(i, i * 10)) }, execA);
    assert.equal(five.ok, true, JSON.stringify(five));
    assert.equal(five.northStars.length, 5);
    assert.deepEqual(project().northStars.map((item) => item.label), ["目标1", "目标2", "目标3", "目标4", "目标5"]);
    assert.deepEqual(project().northStars.map((item) => item.value), [10, 20, 30, 40, 50]);
    const persisted = savedSeed();
    assert.equal(persisted.northStars.length, 5);
    assert.equal(Object.hasOwn(persisted, "northStar"), false, "project-metrics.json 的 seed 不双写旧 northStar");

    const before = JSON.stringify(project());
    const badCases = [
      ["6 项", { action: "report", northStars: [1, 2, 3, 4, 5, 6].map((i) => star(i)) }, "northStars"],
      ["空数组", { action: "report", northStars: [] }, "northStars"],
      ["非数组字符串", { action: "report", northStars: "目标" }, "northStars"],
      ["非数组 null", { action: "report", northStars: null }, "northStars"],
      ["非数组对象", { action: "report", northStars: star(1) }, "northStars"],
      ["空对象项", { action: "report", northStars: [{}] }, "northStars"],
      ["空字符串项", { action: "report", northStars: ["   "] }, "northStars"],
    ];
    for (const [name, args, field] of badCases) {
      const result = await tool.execute(args, execA);
      assert.equal(result.ok, false, `${name} 必须拒绝`);
      assert.equal(result.status, 422, name);
      assert.equal(result.field, field, name);
      assert.match(result.error, /northStars/, name);
    }
    assert.equal(JSON.stringify(project()), before, "非法写入不改变已有项目卡");
  } finally {
    world.tmp.cleanup();
  }
});

test("northStars：旧 northStar 读写别名；同报冲突拒绝；已有 2–5 项时旧单值拒绝；显式数组可缩容；未给字段保留", async () => {
  const world = makeWorld();
  try {
    const { tool, execA, project, savedSeed } = world;
    const legacyWrite = await tool.execute({ action: "report", northStar: star(9, 99) }, execA);
    assert.equal(legacyWrite.ok, true, JSON.stringify(legacyWrite));
    assert.deepEqual(legacyWrite.updatedFields, ["northStar"]);
    assert.equal(legacyWrite.northStars.length, 1);
    assert.equal(legacyWrite.northStar.label, "目标9");
    assert.equal(savedSeed().northStars[0].value, 99);
    assert.equal(Object.hasOwn(savedSeed(), "northStar"), false, "旧字段写入也迁移为 canonical northStars");
    assert.deepEqual(project().northStars.map((item) => item.label), ["目标9"], "旧 seed 读取迁移为 1 项");
    assert.equal(project().northStar.label, "目标9", "旧 northStar 读别名派生首项");

    const legacyString = await tool.execute({ action: "report", northStar: "有效样本数" }, execA);
    assert.equal(legacyString.ok, true, JSON.stringify(legacyString));
    assert.equal(legacyString.northStars.length, 1);
    assert.equal(legacyString.northStars[0].label, "有效样本数");
    assert.equal(legacyString.northStar.value, null);

    const five = await tool.execute({ action: "report", northStars: [1, 2, 3, 4, 5].map((i) => star(i, i)) }, execA);
    assert.equal(five.ok, true, JSON.stringify(five));
    const beforeConflict = JSON.stringify(project());
    const conflict = await tool.execute({
      action: "report",
      northStar: star(8, 8),
      northStars: [star(1, 1), star(2, 2)],
    }, execA);
    assert.equal(conflict.ok, false);
    assert.equal(conflict.status, 422);
    assert.equal(conflict.code, "TASK_REPORT_PAYLOAD_CONFLICT");
    assert.match(conflict.error, /northStar.*northStars|northStars.*northStar/);
    assert.equal(JSON.stringify(project()), beforeConflict, "同报冲突不保存");

    const shrinkByLegacy = await tool.execute({ action: "report", northStar: star(7, 7) }, execA);
    assert.equal(shrinkByLegacy.ok, false, "已有 2–5 项时旧单值写入必须拒绝");
    assert.equal(shrinkByLegacy.status, 422);
    assert.equal(shrinkByLegacy.field, "northStar");
    assert.match(shrinkByLegacy.error, /northStars/);
    assert.equal(JSON.stringify(project()), beforeConflict, "旧单值不能无意缩容");

    const retained = await tool.execute({
      action: "report",
      funnel: [{ label: "候选", value: 3 }, { label: "确认", value: 1 }],
    }, execA);
    assert.equal(retained.ok, true, JSON.stringify(retained));
    assert.equal(project().northStars.length, 5, "未给 northStars 时保留整组");
    assert.equal(retained.northStars.length, 5);

    const replaced = await tool.execute({ action: "report", northStars: [star(11), star(12)] }, execA);
    assert.equal(replaced.ok, true, JSON.stringify(replaced));
    assert.deepEqual(project().northStars.map((item) => item.label), ["目标11", "目标12"], "整组替换");

    const explicitShrink = await tool.execute({ action: "report", northStars: [star(1, 1)] }, execA);
    assert.equal(explicitShrink.ok, true, JSON.stringify(explicitShrink));
    assert.equal(project().northStars.length, 1, "显式 northStars 1 项可有意缩容");
    assert.equal(project().northStars[0].label, "目标1");
    assert.equal(Object.hasOwn(savedSeed(), "northStar"), false);
  } finally {
    world.tmp.cleanup();
  }
});

test("northStars：旧 project-metrics.json 的 northStar 读取迁移为 1 项，写回只落 canonical", async () => {
  const tmp = withTempDir("north-stars-migrate-");
  try {
    const { engine } = makeEngine(tmp.dir, makeRunner());
    const statePath = engine.workMetricsStatePath();
    writeFileSync(statePath, JSON.stringify({
      version: 1,
      projects: {
        "ws-old": {
          workspaceId: "ws-old",
          metrics: [],
          seed: {
            name: "旧项目",
            goal: "旧目标",
            northStar: { key: "legacy", label: "旧北极星", value: 4, unit: "个", asOf: AT, evidence: "work/old.md" },
          },
          updatedAt: AT,
        },
      },
    }), "utf8");
    assert.equal(engine.loadWorkMetricsState().loaded, true);
    const loaded = engine.workMetrics().projects.find((item) => item.workspaceId === "ws-old");
    assert.equal(loaded.northStars.length, 1);
    assert.equal(loaded.northStars[0].label, "旧北极星");
    assert.equal(loaded.northStar.label, "旧北极星", "读取投影派生首项");

    assert.equal(engine.claimProjectOwner({ workspaceId: "ws-old", sessionId: "s-old" }).ok, true);
    const saved = engine.saveProjectSeed({
      workspaceId: "ws-old", sessionId: "s-old",
      seed: { goal: "旧目标", northStars: loaded.northStars },
    });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    const onDisk = JSON.parse(readFileSync(statePath, "utf8")).projects["ws-old"].seed;
    assert.equal(onDisk.northStars.length, 1);
    assert.equal(Object.hasOwn(onDisk, "northStar"), false);
  } finally {
    tmp.cleanup();
  }
});

test("northStars：投影与工作台读取兼容旧 northStar、派生首项并返回全部 northStars；outcomeMetrics 不被自动升格", () => {
  const legacy = {
    workspaceId: "ws-p", name: "旧种子", goal: "目标",
    northStar: { key: "legacy", label: "旧北极星", value: 1 },
    outcomeMetrics: [
      { key: "m1", label: "指标一", value: 1, evidence: "work/m1.md" },
      { key: "m2", label: "指标二", value: 2, evidence: "work/m2.md" },
      { key: "m3", label: "指标三", value: 3, evidence: "work/m3.md" },
    ],
  };
  const projection = buildWorkProjection({
    projects: [legacy],
    workspaces: [{ id: "ws-p", title: "项目 P", path: "/proj/p" }],
    now: AT,
  });
  const project = projection.projects.find((item) => item.workspaceId === "ws-p");
  assert.equal(project.northStars.length, 1);
  assert.equal(project.northStars[0].label, "旧北极星");
  assert.equal(project.northStar.label, "旧北极星");
  assert.equal(project.outcomeMetrics.length, 3, "outcomeMetrics 上限仍为 3");

  const multi = buildWorkProjection({
    projects: [{
      workspaceId: "ws-m", name: "多目标", goal: "目标",
      northStars: [1, 2, 3, 4, 5].map((i) => star(i, i)),
      outcomeMetrics: [],
    }],
    workspaces: [{ id: "ws-m", title: "项目 M", path: "/proj/m" }],
    now: AT,
  });
  const multiProject = multi.projects.find((item) => item.workspaceId === "ws-m");
  assert.equal(multiProject.northStars.length, 5);
  assert.equal(multiProject.northStar.label, "目标1");
  assert.equal(multiProject.outcomeMetrics.length, 0, "不按名称/顺序从 outcomeMetrics 自动升格");

  const onlyMetrics = buildWorkProjection({
    projects: [{
      workspaceId: "ws-o", name: "仅指标", goal: "目标",
      outcomeMetrics: legacy.outcomeMetrics,
    }],
    workspaces: [{ id: "ws-o", title: "项目 O", path: "/proj/o" }],
    now: AT,
  }).projects.find((item) => item.workspaceId === "ws-o");
  assert.deepEqual(onlyMetrics.northStars, [], "仅有 outcomeMetrics 时 northStars 保持空");
  assert.equal(onlyMetrics.outcomeMetrics.length, 3);

  const viewMulti = workbenchView({
    ok: true,
    workbench: { version: 1, counts: { projects: 1 }, projects: [{
      id: "project:ws-m", workspaceId: "ws-m", name: "多目标",
      northStars: [1, 2, 3, 4, 5].map((i) => star(i, i)),
      northStar: star(1, 1),
      outcomeMetrics: [], summary: true,
    }] },
  }).projects[0];
  assert.equal(viewMulti.northStars.length, 5, "工作台视图保留全部 5 项");
  assert.equal(viewMulti.northStar.label, "目标1", "工作台旧读端派生首项");

  const viewLegacy = workbenchView({
    ok: true,
    workbench: { version: 1, counts: { projects: 1 }, projects: [{
      id: "project:ws-p", workspaceId: "ws-p", name: "旧种子",
      northStar: { key: "legacy", label: "旧北极星", value: 1 },
      outcomeMetrics: [], summary: true,
    }] },
  }).projects[0];
  assert.equal(viewLegacy.northStars.length, 1, "旧服务端只给 northStar 时派生 1 项 northStars");
  assert.equal(viewLegacy.northStar.label, "旧北极星");
});

test("northStars 与 outcomeMetrics 互不推断：写 northStars 不造指标，写 metric 不造主目标", async () => {
  const world = makeWorld();
  try {
    const { tool, execA, engine, project } = world;
    const metric = await engine.reportWorkMetric({
      workspaceId: "ws-a", sessionId: "s-owner-a",
      metric: { key: "process", label: "过程指标", value: 3, unit: "个", asOf: AT, evidence: "work/process.md" },
    });
    assert.equal(metric.ok, true, JSON.stringify(metric));
    assert.equal((project().northStars || []).length, 0, "metric 不自动升格为 northStars");

    const reported = await tool.execute({ action: "report", northStars: [star(1), star(2)] }, execA);
    assert.equal(reported.ok, true, JSON.stringify(reported));
    assert.equal(project().northStars.length, 2);
    assert.deepEqual(project().outcomeMetrics.map((item) => item.key), ["process"], "写 northStars 不新增或改写 outcomeMetrics");
  } finally {
    world.tmp.cleanup();
  }
});

test("northStars：引擎直接写入也校验 1–5 项与数组形状，拒绝不清空已有种子", () => {
  const world = makeWorld({ seed: { goal: "保底目标", northStars: [star(1), star(2)] } });
  try {
    const { engine } = world;
    for (const [name, seed] of [
      ["空数组", { northStars: [] }],
      ["6 项", { northStars: [1, 2, 3, 4, 5, 6].map((i) => star(i)) }],
      ["非数组", { northStars: "目标" }],
      ["同时写两字段", { northStar: star(1), northStars: [star(1)] }],
      ["坏项", { northStars: [{}] }],
      ["snake_case 空数组", { north_star: [] }],
      ["snake_case 6 项", { north_star: [1, 2, 3, 4, 5, 6].map((i) => star(i)) }],
    ]) {
      const result = engine.saveProjectSeed({ workspaceId: "ws-a", sessionId: "s-owner-a", seed });
      assert.equal(result.ok, false, `${name} 应拒绝`);
      assert.equal(result.code, "PROJECT_SEED_INVALID", name);
    }
    const legacyShrink = engine.saveProjectSeed({
      workspaceId: "ws-a", sessionId: "s-owner-a", seed: { northStar: star(9) },
    });
    assert.equal(legacyShrink.ok, false, "直接引擎写入也不能在 2–5 项时用旧单值缩容");
    assert.equal(legacyShrink.code, "PROJECT_SEED_INVALID");
    const snakeShrink = engine.saveProjectSeed({
      workspaceId: "ws-a", sessionId: "s-owner-a", seed: { north_star: star(9) },
    });
    assert.equal(snakeShrink.ok, false, "snake_case 旧字段也不能绕过写入校验");
    const saved = world.project();
    assert.equal(saved.goal, "保底目标");
    assert.equal(saved.northStars.length, 2);
  } finally {
    world.tmp.cleanup();
  }
});
