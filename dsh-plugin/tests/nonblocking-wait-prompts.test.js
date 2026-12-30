// 等待真人决策不阻塞其他工作的提示词/提醒文案对齐回归。
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { occupancyReminderText, ownerDispatchCheckText } from "../lib/occupancy-prompt.js";
import { injectCompactionReview } from "../lib/owner-reminder-events.js";
import { PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT } from "../lib/project-owner-goal-surface.js";
import { makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

const AT = "2026-01-01T00:00:00.000Z";

test("管理基线、SKILL 与在岗检查卡统一：可问但不中止其他工作，只挂依赖分支，不轮询/暂停整任务", () => {
  assert.match(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT, /需要真人决策时可以问，但提问不停止其他工作/);
  assert.match(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT, /只挂起依赖该决定的分支/);
  assert.match(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT, /不暂停整个任务、不轮询等回复/);
  assert.match(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT, /high_risk.*只在需要的任务\/分支上挂/);
  assert.match(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT, /问与答都不等于签字/);
  assert.match(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT, /用户本轮明示/);
  assert.match(PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT, /project_final/);

  const skill = readFileSync(new URL("../skill/agent-cluster/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /## 停止与预算[\s\S]*可问；只挂依赖分支，其余继续，不轮询。/);
  assert.match(skill, /问答与沉默不等于签字；high_risk\/project_final\/不可逆仍须用户本轮明示/);

  const card = ownerDispatchCheckText();
  assert.match(card, /拆解—构型—团队—复核/);
  assert.match(card, /等待真人决策不等于停工/);
  assert.match(card, /只挂起依赖该决定的分支/);
  assert.match(card, /不暂停整个任务、不轮询、不重复催问/);
  assert.match(card, /问答与沉默不等于签字；high_risk\/project_final\/不可逆仍须用户本轮明示/);
  assert.match(card, /即使已有 subagent 或常驻团队/);
  assert.match(occupancyReminderText(10), /等待真人决策不等于停工/);
});

test("压缩后复习静默注入加入等待不阻塞/只挂依赖分支；不改变静默 inject 通道", () => {
  const injected = [];
  const agent = { id: "s-owner", status: "idle", inject: (message) => injected.push(message), steer: () => { throw new Error("不得 steer"); } };
  const ctx = { get: (name) => (name === "agents" ? { get: (id) => (id === "s-owner" ? agent : null) } : null) };
  const engine = {
    disposed: false, readOnly: false, quarantined: false,
    projectOwners: { findActiveBySession: (id) => (id === "s-owner" ? [{ entry: { sessionId: id } }] : []) },
    isProjectOwnerStoodDown: () => false,
    occupancy: { pendingReminder: () => null },
  };
  const handled = injectCompactionReview({
    ctx, engine,
    session: { id: "s-owner", header: { id: "s-owner" } },
    event: { type: "compaction/end", seq: 7 },
  });
  assert.equal(handled, true);
  assert.equal(injected.length, 1);
  assert.equal(injected[0].source.kind, "plugin-compaction-skill-review");
  const text = injected[0].content[0].text;
  assert.match(text, /等待真人决策不等于停工：可问，但只挂依赖分支，其余继续，不轮询/);
  assert.match(text, /问答与沉默不等于签字；high_risk\/project_final\/不可逆仍须用户本轮明示/);
  assert.match(text, /重新理解管理方法论/);
});

test("DUTY 的等待人工提示与 footer 明确只挂依赖分支、不因等待停工", async (t) => {
  const tmp = withTempDir("ac-wait-duty-");
  t.after(() => tmp.cleanup());
  const { engine, store } = makeEngine(tmp.dir, makeRunner());
  store.saveCampaign({
    id: "c-duty-wait", title: "d", objective: "d", status: "awaiting-human", stage: "S2",
    workspaceId: "ws-duty", workspace: { id: "ws-duty", path: tmp.dir },
    createdAt: AT, updatedAt: AT, nodes: [], units: [], reports: [], events: [], policy: {}, supervisor: null,
    awaitingReason: "节点 u1 请求人工决定",
  });
  const item = { id: "duty_wait_1", priority: 3, kind: "awaiting-human", campaignId: "c-duty-wait", workspaceId: "ws-duty", revision: 2, subjectKey: "await" };
  const line = engine.dutyLineOf(item);
  assert.ok(line.startsWith("- p3 awaiting-human · c-duty-wait · revision 2 · duty_wait_1"), "保留原行前缀兼容旧解析");
  assert.match(line, /仅依赖该决定的分支等待/);
  assert.match(line, /问答与沉默不等于签字/);
  const text = engine.dutyTextOf([item]);
  assert.match(text, /等待不等于停工：可问，但只挂依赖分支，其余继续，不轮询/);
  assert.match(text, /问答与沉默不等于签字，high_risk\/project_final\/不可逆仍须用户本轮明示/);
});
