// 夜间隔离开发（未写入主仓库）：主目标 vs 过程指标可见性与定时唤醒自动对齐自检。
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { projectTaskCard } from "../lib/task-entry.js";
import { createClusterTools } from "../lib/tools.js";
import { maybeInjectObjectiveAlignmentOnScheduleWake } from "../lib/index.js";
import { withTempDir } from "./fake-runner.mjs";

async function officialValidator() {
  try {
    const p = join(homedir(), ".dsh/runtime/node_modules/@deepseek-ai/dsh-tools/lib/types/json-schema.js");
    return (await import(pathToFileURL(p).href)).validateJsonSchemaValue;
  } catch { return null; }
}

test("projectTaskCard 回传 goal 与 doneWhen 原文；northStar/metric 参数描述明确区分主目标完成度与过程指标", () => {
  const card = projectTaskCard({
    id: "c-align", status: "running",
    taskEntry: { config: "watch", goal: "全量 120 自研 + 25 开源应用全部源码裁决+候选实测+进全召回闭环账本", doneWhen: "分母 120 应用全部进入闭环账本才算完成，指标A 漏洞数不是完成判据" },
  });
  assert.match(card.goal, /全量 120 自研/);
  assert.match(card.doneWhen, /指标A 漏洞数不是完成判据/);

  const tools = createClusterTools({ engine: {} });
  const taskTool = (Array.isArray(tools) ? tools : Object.values(tools)).find((t) => t?.name === "cluster_task" && t?.parameters?.properties?.northStar);
  assert.ok(taskTool, "找到窄 cluster_task 工具定义");
  assert.match(taskTool.parameters.properties.northStar.description, /主目标进度/);
  assert.match(taskTool.parameters.properties.northStar.description, /过程指标用 metric/);
  assert.match(taskTool.parameters.properties.metric.description, /过程指标/);
  assert.equal(taskTool.parameters.additionalProperties, false, "参数封闭白名单");
});

test("定时唤醒 source.kind=schedule 时给在岗 Owner 根会话首拍注入主目标自检卡（含项目卡 goal/northStar）；非 schedule、子代理、非在岗不注入", () => {
  const injected = [];
  const agent = { id: "s-owner-1", status: "idle", inject(m) { injected.push(m); } };
  const ctx = { get: (n) => (n === "agents" ? { get: (id) => (id === "s-owner-1" ? agent : null) } : null) };
  const engine = {
    disposed: false, readOnly: false, quarantined: false,
    projectOwners: { findActiveBySession: (id) => (id === "s-owner-1" ? [{ workspaceId: "ws-1", role: "primary", entry: { sessionId: "s-owner-1", state: "active" } }] : []) },
    isProjectOwnerStoodDown: () => false,
    workMetrics: () => ({
      metrics: [],
      projects: [{
        workspaceId: "ws-1",
        goal: "不区分生产/测试，示例范围全部进分母：全量 120 自研全部源码裁决+候选实测+闭环",
        doneWhen: "120 全部分母进闭环账本",
        northStar: { key: "metric_a", label: "指标A 漏洞数", value: 12, unit: "个" },
      }],
    }),
  };
  const session = { id: "s-owner-1", header: { id: "s-owner-1" } };
  const schedEvent = { type: "user/message", seq: 42, data: { message: { role: "user", source: { kind: "schedule" } } } };

  const ok = maybeInjectObjectiveAlignmentOnScheduleWake({ ctx, engine, session, event: schedEvent });
  assert.equal(ok, true);
  assert.equal(injected.length, 1, "定时唤醒恰好注入 1 条主目标自检提醒");
  const txt = injected[0].content[0].text;
  assert.match(txt, /主目标对齐提醒/);
  assert.doesNotMatch(txt, /只提醒不拦截|确定性提醒|插件自动附加|确定性摘要|主目标对齐自检/);
  assert.match(txt, /全量 120 自研全部源码裁决/);
  assert.match(txt, /指标A 漏洞数=12个/);
  assert.match(txt, /更正为主目标进度，过程指标改用 metric/);
  // 该注入随本回合首拍消费（agent.inject 被调用一次）
  assert.equal(injected[0].source.kind, "plugin-objective-align");

  // 普通人工 user 消息不注入
  assert.equal(maybeInjectObjectiveAlignmentOnScheduleWake({
    ctx, engine, session,
    event: { type: "user/message", seq: 43, data: { message: { role: "user", source: { kind: "user" } } } },
  }), false);
  // 子代理会话不注入
  assert.equal(maybeInjectObjectiveAlignmentOnScheduleWake({
    ctx, engine, session: { id: "s-owner-1", header: { id: "s-owner-1", parentSession: "root-1" } }, event: schedEvent,
  }), false);
  // 非在岗负责人（真实 registry 无匹配返回空数组）不注入
  const emptyOwnerEngine = { ...engine, projectOwners: { findActiveBySession: () => [] } };
  assert.equal(maybeInjectObjectiveAlignmentOnScheduleWake({
    ctx, engine: emptyOwnerEngine, session, event: schedEvent,
  }), false);
  assert.equal(injected.length, 1, "非触发场景均不产生额外注入");
  // 真实接口也兼容命中为单个对象（非数组）形状
  const objectOwnerEngine = {
    ...engine,
    projectOwners: {
      findActiveBySession: () => ({ workspaceId: "ws-1", role: "primary", entry: { sessionId: "s-owner-1", state: "active" } }),
    },
  };
  assert.equal(maybeInjectObjectiveAlignmentOnScheduleWake({
    ctx, engine: objectOwnerEngine, session, event: { ...schedEvent, seq: 44 },
  }), true);
  assert.equal(injected.length, 2, "单对象命中同样正常注入");
  assert.equal(injected[1].source.kind, "plugin-objective-align");
  assert.match(injected[1].content[0].text, /主目标对齐提醒/);
});

test("主目标注入文本 schema 无需校验但 view 卡片字段（goal/doneWhen）形状为字符串", () => {
  const c1 = projectTaskCard({ id: "c-old", status: "completed", objective: "老格式 objective 字符串" });
  assert.equal(c1.goal, "老格式 objective 字符串");
  assert.equal(typeof c1.doneWhen, "string");
});

test("定时唤醒主目标对齐：northStars 多项全部展示并能单独触发自检卡", () => {
  const injected = [];
  const agent = { id: "s-owner-m", status: "idle", inject(m) { injected.push(m); } };
  const ctx = { get: (n) => (n === "agents" ? { get: (id) => (id === "s-owner-m" ? agent : null) } : null) };
  const northStars = [1, 2, 3, 4, 5].map((i) => ({
    key: `goal-${i}`, label: `目标${i}进度`, value: i * 10, unit: "项",
  }));
  const engine = {
    disposed: false, readOnly: false, quarantined: false,
    projectOwners: { findActiveBySession: (id) => (id === "s-owner-m" ? [{ workspaceId: "ws-m", role: "primary", entry: { sessionId: "s-owner-m", state: "active" } }] : []) },
    isProjectOwnerStoodDown: () => false,
    workMetrics: () => ({ metrics: [], projects: [{ workspaceId: "ws-m", northStars }] }),
  };
  const session = { id: "s-owner-m", header: { id: "s-owner-m" } };
  const ok = maybeInjectObjectiveAlignmentOnScheduleWake({
    ctx, engine, session,
    event: { type: "user/message", seq: 51, data: { message: { role: "user", source: { kind: "schedule" } } } },
  });
  assert.equal(ok, true, "仅有 northStars 时也应触发主目标对齐自检");
  assert.equal(injected.length, 1);
  const text = injected[0].content[0].text;
  assert.match(text, /当前 northStars：/);
  for (const star of northStars) {
    assert.ok(text.includes(`${star.label}=${star.value}项`), `应展示 ${star.label}=${star.value}项`);
  }
  assert.equal((text.match(/目标\d进度=/g) || []).length, 5, "1–5 项目标全部展示不截断");
});
