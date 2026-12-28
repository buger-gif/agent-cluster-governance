/**
 * awaiting-human-redelivery.test.js — awaiting-human 的 P0 定期重投与人类决策后计数重置。
 *
 * 覆盖：
 * - redeliverAwaitingHuman 默认每 5 分钟重投一次，最多 3 次；每次计数、写 awaitingReportAt、发 P0；
 * - policy.awaitingRedeliverMs / awaitingRedeliverLimit 可覆盖节奏与上限；
 * - 停机负责人跳过，不推进计数、不写时间、不发 P0；
 * - 人类 revise 仍处 awaiting-human 时不清零；approve / answerQuestion approve / abandon 离开 awaiting-human 时清零计数与时间。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { makeEngine, makeRunner, MODEL_CATALOG, baseRequest, settle, waitFor, withTempDir } from "./fake-runner.mjs";
import { panelActor } from "./helpers/actor.mjs";

const AT = "2026-12-14T00:00:00.000Z";
const MIN = 60_000;

function clockEngine(dir) {
  const clock = { ms: Date.parse(AT) };
  const { store, engine } = makeEngine(dir, makeRunner(), {
    modelCatalog: MODEL_CATALOG,
    now: () => new Date(clock.ms),
  });
  return { store, engine, clock };
}

function waitingCampaign(over = {}) {
  return {
    id: "c-wait",
    title: "等待人工",
    objective: "等待人工确认范围",
    status: "awaiting-human",
    stage: "S2",
    createdAt: AT,
    updatedAt: AT,
    awaitingReportAt: AT,
    workspaceId: "ws-wait",
    workspace: { id: "ws-wait", path: "/tmp/ws-wait" },
    nodes: [{ id: "u1", kind: "unit", status: "deferred" }],
    units: [],
    reports: [],
    approvals: [],
    questions: [],
    events: [],
    policy: {},
    plan: { revision: 1 },
    supervisor: { sessionId: "owner-wait" },
    awaitingReason: "等待人类确认范围",
    ...over,
  };
}

function p0WaitingReports(campaign) {
  return (campaign.reports || []).filter((report) => report.kind === "p0" && String(report.text || "").includes("【等待人工】"));
}

async function startStrictR2(engine) {
  const started = await engine.startCampaign(baseRequest({
    taskSpec: { ...baseRequest().taskSpec, risk: "r2" },
    plan: { ...baseRequest().plan, verify: true },
    policy: { autonomy: "strict" },
  }));
  assert.equal(started.ok, true, JSON.stringify(started.errors));
  const campaign = await settle(engine, started.campaign.id);
  assert.equal(campaign.status, "awaiting-human");
  return campaign;
}

async function startR3Question(engine) {
  const started = await engine.startCampaign(baseRequest({
    stage: "S4",
    taskSpec: { ...baseRequest().taskSpec, risk: "r3" },
    plan: { ...baseRequest().plan, verify: true },
  }));
  assert.equal(started.ok, true, JSON.stringify(started.errors));
  const campaign = await settle(engine, started.campaign.id);
  assert.equal(campaign.status, "awaiting-human");
  const question = campaign.questions.find((item) => item.state === "open");
  assert.ok(question, "r3 延期应生成 open question");
  return { campaign, question };
}

function seedRedeliveryCounters(engine, campaignId, count = 2) {
  const stored = engine.get(campaignId);
  const seededAt = new Date(engine.nowMs()).toISOString();
  engine.store.saveCampaign({ ...stored, awaitingRedeliveries: count, awaitingReportAt: seededAt });
  return seededAt;
}

test("awaiting-human 重投：默认每 5 分钟一次、最多 3 次，每次计数并写 awaitingReportAt/P0 文案", (t) => {
  const tmp = withTempDir("ac-awaiting-cadence-");
  t.after(() => tmp.cleanup());
  const { engine, store, clock } = clockEngine(tmp.dir);
  try {
    store.saveCampaign(waitingCampaign());
    const step = (ms) => { clock.ms += ms; return engine.redeliverAwaitingHuman(store.getCampaign("c-wait")); };

    assert.equal(step(0), false, "刚进入 awaiting-human 不满 5 分钟不重投");
    assert.equal(step(4 * MIN), false, "4 分钟未到节奏不重投");
    assert.equal(p0WaitingReports(store.getCampaign("c-wait")).length, 0);

    assert.equal(step(1 * MIN), true, "满 5 分钟第 1 次重投");
    let campaign = store.getCampaign("c-wait");
    assert.equal(campaign.awaitingRedeliveries, 1);
    assert.equal(campaign.awaitingReportAt, new Date(clock.ms).toISOString());
    assert.equal(p0WaitingReports(campaign).length, 1);
    assert.match(p0WaitingReports(campaign)[0].text, /【等待人工】等待人类确认范围（第 1 次提醒）/);

    assert.equal(step(4 * MIN), false, "第 1 次后 4 分钟内不重投");
    assert.equal(step(1 * MIN), true, "第 1 次后满 5 分钟第 2 次重投");
    campaign = store.getCampaign("c-wait");
    assert.equal(campaign.awaitingRedeliveries, 2);
    assert.equal(p0WaitingReports(campaign).at(-1).text.includes("第 2 次提醒"), true);

    assert.equal(step(5 * MIN), true, "满 5 分钟第 3 次重投");
    campaign = store.getCampaign("c-wait");
    assert.equal(campaign.awaitingRedeliveries, 3);
    assert.equal(p0WaitingReports(campaign).at(-1).text.includes("第 3 次提醒"), true);

    assert.equal(step(60 * MIN), false, "达到 3 次上限后不再重投");
    campaign = store.getCampaign("c-wait");
    assert.equal(campaign.awaitingRedeliveries, 3);
    assert.equal(p0WaitingReports(campaign).length, 3);
  } finally {
    engine.dispose();
  }
});

test("awaiting-human 重投：policy.awaitingRedeliverMs / awaitingRedeliverLimit 可覆盖节奏与上限", (t) => {
  const tmp = withTempDir("ac-awaiting-override-");
  t.after(() => tmp.cleanup());
  const { engine, store, clock } = clockEngine(tmp.dir);
  try {
    store.saveCampaign(waitingCampaign({ policy: { awaitingRedeliverMs: 1000, awaitingRedeliverLimit: 2 } }));
    const step = (ms) => { clock.ms += ms; return engine.redeliverAwaitingHuman(store.getCampaign("c-wait")); };

    assert.equal(step(999), false, "小于覆盖后的 1 秒节奏不重投");
    assert.equal(step(1), true, "满覆盖节奏 1 秒触发第 1 次");
    assert.equal(step(999), false);
    assert.equal(step(1), true, "第 2 次触发");
    assert.equal(step(5000), false, "覆盖后的上限 2 次到达后不再重投");
    const campaign = store.getCampaign("c-wait");
    assert.equal(campaign.awaitingRedeliveries, 2);
    assert.equal(p0WaitingReports(campaign).length, 2);
  } finally {
    engine.dispose();
  }
});

test("awaiting-human 重投：停机负责人跳过，不推进计数/时间、不发 P0", (t) => {
  const tmp = withTempDir("ac-awaiting-standdown-");
  t.after(() => tmp.cleanup());
  const { engine, store, clock } = clockEngine(tmp.dir);
  try {
    store.saveCampaign(waitingCampaign({ supervisor: { sessionId: "owner-stood" } }));
    engine.isProjectOwnerStoodDown = (sid) => sid === "owner-stood";
    clock.ms += 10 * MIN;
    assert.equal(engine.redeliverAwaitingHuman(store.getCampaign("c-wait")), false);
    const campaign = store.getCampaign("c-wait");
    assert.equal(campaign.awaitingRedeliveries ?? 0, 0, "停机不推进计数");
    assert.equal(campaign.awaitingReportAt, AT, "停机不改写重投时间");
    assert.equal(p0WaitingReports(campaign).length, 0, "停机不发 P0");
  } finally {
    engine.dispose();
  }
});

test("awaiting-human 人类决策：revise 仍处 awaiting-human 不清零；approve 离开后清零计数与时间", async (t) => {
  const tmp = withTempDir("ac-awaiting-reset-approve-");
  t.after(() => tmp.cleanup());
  const { engine } = makeEngine(tmp.dir, makeRunner(), { modelCatalog: MODEL_CATALOG });
  try {
    const r3 = await startR3Question(engine);
    const seededAt = seedRedeliveryCounters(engine, r3.campaign.id, 2);
    const revise = await engine.answerQuestion(r3.campaign.id, r3.question.id, {
      answer: { id: "revise" },
      actor: panelActor(),
    });
    assert.equal(revise.ok, true, revise.error);
    const stillWaiting = engine.get(r3.campaign.id);
    assert.equal(stillWaiting.status, "awaiting-human");
    assert.equal(stillWaiting.awaitingRedeliveries, 2, "仍处 awaiting-human 不得清零计数");
    assert.equal(stillWaiting.awaitingReportAt, seededAt, "仍处 awaiting-human 不得清时间");

    const campaign = await startStrictR2(engine);
    seedRedeliveryCounters(engine, campaign.id, 2);
    engine.schedule = () => {};
    const approve = await engine.approve(campaign.id, { actor: panelActor(), approver: "human" });
    assert.equal(approve.ok, true, approve.error);
    const afterApprove = engine.get(campaign.id);
    assert.notEqual(afterApprove.status, "awaiting-human", "approve 后离开 awaiting-human");
    assert.equal(afterApprove.awaitingRedeliveries, 0, "离开 awaiting-human 后清零计数");
    assert.equal(afterApprove.awaitingReportAt, null, "离开 awaiting-human 后清时间");
  } finally {
    engine.dispose();
  }
});

test("awaiting-human 人类决策：answerQuestion approve / abandon 离开 awaiting-human 时清零重投计数", async (t) => {
  for (const effect of ["approve", "abandon"]) {
    const tmp = withTempDir(`ac-awaiting-reset-${effect}-`);
    const { engine } = makeEngine(tmp.dir, makeRunner(), { modelCatalog: MODEL_CATALOG });
    try {
      const { campaign, question } = await startR3Question(engine);
      seedRedeliveryCounters(engine, campaign.id, 2);
      engine.schedule = () => {};
      const result = await engine.answerQuestion(campaign.id, question.id, {
        answer: { id: effect },
        actor: panelActor(),
      });
      assert.equal(result.ok, true, result.error);
      const after = engine.get(campaign.id);
      assert.notEqual(after.status, "awaiting-human", `${effect} 后离开 awaiting-human`);
      assert.equal(after.awaitingRedeliveries, 0, `${effect} 后清零计数`);
      assert.equal(after.awaitingReportAt, null, `${effect} 后清时间`);
    } finally {
      engine.dispose();
      tmp.cleanup();
    }
  }
});

test("project_final gate：达到 3 次重投后 deliver → reject → 重新 awaiting-human，新等待期 5 分钟后重新发 P0", async (t) => {
  const tmp = withTempDir("ac-awaiting-deliver-reject-");
  t.after(() => tmp.cleanup());
  const { engine, store, clock } = clockEngine(tmp.dir);
  try {
    const started = await engine.startCampaign(baseRequest({
      plan: { units: [{ title: "一", prompt: "读 a" }], verify: true },
      taskEntry: { config: "single", mode: "gated", gates: ["project_final"], doneWhen: "d", boundary: {} },
    }));
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    const id = started.campaign.id;
    const waiting = await settle(engine, id);
    assert.equal(waiting.status, "awaiting-human");
    assert.ok(waiting.approvals.some((item) => item.state === "pending" && item.gate === "project_final"));
    let campaign = store.getCampaign(id);
    clock.ms = Date.parse(campaign.updatedAt);

    // 旧等待期连续重投到 3 次上限。
    for (let i = 1; i <= 3; i += 1) {
      clock.ms += 5 * MIN;
      assert.equal(engine.redeliverAwaitingHuman(store.getCampaign(id)), true, `旧等待期第 ${i} 次重投`);
    }
    campaign = store.getCampaign(id);
    assert.equal(campaign.awaitingRedeliveries, 3);
    assert.equal(p0WaitingReports(campaign).length, 3);
    clock.ms += 5 * MIN;
    assert.equal(engine.redeliverAwaitingHuman(store.getCampaign(id)), false, "旧等待期达到上限后静默");

    // deliver 离开 awaiting-human → 计数/时间清零。
    const delivered = engine.deliver(id);
    assert.equal(delivered.ok, true, delivered.error || delivered.code);
    campaign = store.getCampaign(id);
    assert.equal(campaign.status, "delivered");
    assert.equal(campaign.awaitingRedeliveries, 0, "deliver 后清零计数");
    assert.equal(campaign.awaitingReportAt, null, "deliver 后清时间");

    // reject 回到 planned → 计数/时间清零；重新调度再次停在 project_final gate。
    const rejected = engine.reject(id, { reason: "复测打回" });
    assert.equal(rejected.ok, true, rejected.error || rejected.code);
    campaign = store.getCampaign(id);
    assert.equal(campaign.status, "planned");
    assert.equal(campaign.awaitingRedeliveries, 0, "reject 后清零计数");
    assert.equal(campaign.awaitingReportAt, null, "reject 后清时间");
    await waitFor(() => store.getCampaign(id)?.status === "awaiting-human", { label: "重新进入 project_final awaiting-human" });
    campaign = store.getCampaign(id);
    clock.ms = Date.parse(campaign.updatedAt);
    assert.ok(campaign.approvals.some((item) => item.state === "pending" && item.gate === "project_final"), "新等待期仍是同一 project_final gate");
    assert.equal(campaign.awaitingRedeliveries, 0, "新等待期从 0 开始计数");
    assert.equal(campaign.awaitingReportAt, null, "新等待期重投时间为空");
    const beforeP0 = p0WaitingReports(campaign).length;

    // 新等待期满 5 分钟重新发出 P0，不再被旧等待期的 3 次上限永久抑制。
    clock.ms += 5 * MIN;
    assert.equal(engine.redeliverAwaitingHuman(store.getCampaign(id)), true, "新等待期 5 分钟后重新发 P0");
    campaign = store.getCampaign(id);
    assert.equal(campaign.awaitingRedeliveries, 1);
    assert.equal(p0WaitingReports(campaign).length, beforeP0 + 1);
    assert.match(p0WaitingReports(campaign).at(-1).text, /第 1 次提醒/);
  } finally {
    engine.dispose();
  }
});

test("pause()/cancel() 离开 awaiting-human 时清零重投计数与时间", (t) => {
  for (const action of ["pause", "cancel"]) {
    const tmp = withTempDir(`ac-awaiting-${action}-`);
    const { engine, store } = clockEngine(tmp.dir);
    try {
      store.saveCampaign(waitingCampaign({ awaitingRedeliveries: 3 }));
      const out = action === "pause" ? engine.pause("c-wait") : engine.cancel("c-wait");
      assert.equal(out.ok, true, out.error || out.code);
      const after = store.getCampaign("c-wait");
      assert.equal(after.status, action === "pause" ? "paused" : "cancelled");
      assert.equal(after.awaitingRedeliveries, 0, `${action} 后清零计数`);
      assert.equal(after.awaitingReportAt, null, `${action} 后清时间`);
    } finally {
      engine.dispose();
      tmp.cleanup();
    }
  }
});
