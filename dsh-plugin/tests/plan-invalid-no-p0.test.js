/**
 * 0045 §8：普通 plan_invalid 是配置/执行错误，只在任务/blocked 留可操作事实并去重；
 * 不生成 P0 report，不派生 p0.unacked / campaign.blocked duty，不自动唤醒 root。
 * 真实 P0/gates/最终结果/安全红线通道不在本测试改动的范围内（由既有 duty 测试覆盖）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { baseRequest, makeEngine, makeRunner, withTempDir } from "./fake-runner.mjs";

function planInvalidRequest() {
  const base = baseRequest();
  return {
    ...base,
    plan: {
      ...base.plan,
      units: [base.plan.units[0]],
      verify: false,
      // 显式 verify:false 与 maxFixRounds>0 矛盾 → 普通 plan_invalid（不是安全红线/gate）。
      maxFixRounds: 3,
    },
    taskSpec: { ...base.taskSpec, units: 1, independentUnits: 1 },
  };
}

test("普通 plan_invalid：无 P0 report、无 p0.unacked/campaign.blocked duty、无投递唤醒；blocked 留可操作事实且重复对账去重", async () => {
  const dir = withTempDir("plan-invalid-no-p0-");
  try {
    const runner = makeRunner();
    const { engine } = makeEngine(dir.dir, runner);
    await engine.init();
    let steered = 0;
    const originalSteer = engine.steerSession.bind(engine);
    engine.steerSession = async (...args) => {
      steered += 1;
      return originalSteer(...args);
    };
    const res = await engine.startCampaign(planInvalidRequest());
    assert.equal(res.ok, false);
    const campaign = engine.store.getCampaign(res.campaign.id);
    assert.equal(campaign.status, "blocked");
    assert.equal(campaign.blocked?.code, "plan_invalid");
    assert.ok(campaign.blocked?.evidence?.errors?.length, "保留逐条错误证据");
    assert.match(String(campaign.blocked?.nextAction || ""), /evidence\.errors/,
      "blocked 留可操作的下一动作");
    assert.match(String(campaign.blocked?.nextAction || ""), /重新 start/);
    assert.ok(Array.isArray(campaign.blocked?.fixHints) && campaign.blocked.fixHints.length > 0);

    assert.equal((campaign.reports || []).filter((r) => r.kind === "p0").length, 0, "不得生成 P0 report");
    assert.equal((campaign.reports || []).length, 0, "普通配置错误不弹 P0/报告");
    const duties = (engine.duty?.list?.() || []).filter((d) => d.campaignId === campaign.id);
    assert.deepEqual(duties, [], "不得派生 p0.unacked 或 campaign.blocked duty");
    const woken = await engine.wakeDuty({});
    assert.equal(woken.woken, 0, "wakeDuty 无自动唤醒");
    assert.equal(steered, 0, "无 report→delivery→root steer 唤醒链");
    assert.equal(runner.calls.filter((call) => call.kind === "unit" || call.kind === "verify").length, 0,
      "plan_invalid 不派任何执行/验收节点");

    // 同一阻断事实被重复对账（例如每次 persist 后的自动 reconcile）不得复活 duty 或重复报告。
    const before = JSON.stringify(campaign.blocked);
    const again = engine.syncCampaignDuty(engine.store.getCampaign(campaign.id));
    const third = engine.syncCampaignDuty(engine.store.getCampaign(campaign.id));
    assert.equal(again.derived, 0);
    assert.equal(third.derived, 0);
    assert.equal(third.created, 0);
    assert.equal(third.updated, 0);
    assert.equal(third.duplicate, 0);
    assert.deepEqual((engine.duty?.list?.() || []).filter((d) => d.campaignId === campaign.id), []);
    const after = engine.store.getCampaign(campaign.id);
    assert.deepEqual(after.blocked, JSON.parse(before), "反复对账不改变/消除可操作阻断事实");
    assert.equal((after.reports || []).length, 0);
    assert.equal(steered, 0);
  } finally {
    dir.cleanup();
  }
});