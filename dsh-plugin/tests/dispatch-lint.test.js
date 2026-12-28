/**
 * dispatch-lint.test.js — 0015 §4.1/§4.2 B1/B2/B3 纯函数单测。
 *
 * 覆盖：verify_unspecified / parallel_clamped 正反例、设计性串行静默、
 * maxParallel=1 静默、缺字段零误报、capacityLine 范本/全局差异/缺字段跳过、
 * dispatchFacts 缺字段 null 与 JSON 可序列化、真实 buildProfile 形状。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { buildProfile } from "../lib/contracts.js";
import { capacityLine, dispatchFacts, dispatchLint } from "../lib/dispatch-lint.js";

const VERIFY_MESSAGE =
  "没传 verify：跑完会停在待验收，不建验收节点；要独立验收传 verify:true，打算自己验收传 verify:false。";

const CAPACITY = { execute: 4, integrate: 4, verify: 2, tool: 4 };

/** 非设计性、会触发 parallel_clamped 的基准快照。 */
function clampedCampaign(overrides = {}) {
  return {
    id: "c-lint",
    topology: "mapReduce",
    profile: { topology: "mapReduce", concurrency: 2, effectiveK: 2, independentVerify: true },
    capacity: { ...CAPACITY },
    policy: { maxParallel: 6, canary: true },
    plan: { independentUnits: 5 },
    verification: { mode: "independent" },
    taskSpec: { risk: "r1", writeMode: "partitioned", coupling: "independent", duration: "oneShot" },
    ...overrides,
  };
}

function parallelOf(campaign) {
  return dispatchLint(campaign).find((item) => item.code === "parallel_clamped");
}

// ---------------------------------------------------------------------------
// verify_unspecified
// ---------------------------------------------------------------------------

test("dispatchLint/verify_unspecified: 未指定验收且独立单元 >1 给精确文案", () => {
  for (const independentUnits of [2, 5]) {
    const campaign = {
      verification: { mode: "unspecified" },
      plan: { independentUnits },
    };
    assert.deepEqual(dispatchLint(campaign), [{ code: "verify_unspecified", message: VERIFY_MESSAGE }]);
  }
});

test("dispatchLint/verify_unspecified: 单独立单元、显式 verify、缺字段都静默", () => {
  assert.deepEqual(dispatchLint({ verification: { mode: "unspecified" }, plan: { independentUnits: 1 } }), []);
  assert.deepEqual(dispatchLint({ verification: { mode: "unspecified" }, plan: { independentUnits: 0 } }), []);
  for (const mode of ["independent", "lead-self"]) {
    assert.deepEqual(dispatchLint({ verification: { mode }, plan: { independentUnits: 5 } }), [], mode);
  }
  assert.deepEqual(dispatchLint({ verification: { mode: "something-else" }, plan: { independentUnits: 5 } }), []);
  assert.deepEqual(dispatchLint({ verification: { mode: "unspecified" } }), [], "缺 independentUnits 静默");
  assert.deepEqual(dispatchLint({ plan: { independentUnits: 5 } }), [], "缺 verification 静默");
  assert.deepEqual(dispatchLint({}), []);
  assert.deepEqual(dispatchLint(null), []);
  assert.deepEqual(dispatchLint(undefined), []);
  assert.deepEqual(dispatchLint("not-a-campaign"), []);
});

test("dispatchLint/verify_unspecified: 独立单元数回落 units 数组长度或顶层 independentUnits", () => {
  assert.equal(dispatchLint({ verification: { mode: "unspecified" }, units: [{ id: "u1" }, { id: "u2" }] }).length, 1);
  assert.equal(dispatchLint({ verification: { mode: "unspecified" }, units: [{ id: "u1" }] }).length, 0);
  assert.equal(dispatchLint({ verification: { mode: "unspecified" }, independentUnits: 3 }).length, 1);
  // 计划期实测层宽优先于拆解单元数：5 个单元只有 1 层并行 → 不算多独立单元
  assert.deepEqual(dispatchLint({
    verification: { mode: "unspecified" },
    plan: { independentUnits: 1 },
    taskSpec: { independentUnits: 5 },
    units: new Array(5).fill({}),
  }), []);
});

// ---------------------------------------------------------------------------
// parallel_clamped
// ---------------------------------------------------------------------------

test("dispatchLint/parallel_clamped: 非设计性串行且 maxParallel > concurrency 提示容量瓶颈", () => {
  const campaign = clampedCampaign();
  const before = JSON.stringify(campaign);
  assert.deepEqual(dispatchLint(campaign), [{
    code: "parallel_clamped",
    message: "你要求最多 6 路，实际并发只有 2（effectiveK=min(execute 4, integrate 4, verify 2, tool 4) 的瓶颈是 verify）。",
  }]);
  assert.equal(JSON.stringify(campaign), before, "纯函数不得改写入参");
});

test("dispatchLint/parallel_clamped: 未传 policy.maxParallel 按缺省 2 判定", () => {
  const campaign = clampedCampaign({
    profile: { topology: "mapReduce", concurrency: 1, effectiveK: 1 },
    capacity: { execute: 2, integrate: 2, verify: 2, tool: 1 },
    policy: {},
    plan: { independentUnits: 3 },
  });
  const advisory = parallelOf(campaign);
  assert.ok(advisory);
  assert.equal(
    advisory.message,
    "你要求最多 2 路，实际并发只有 1（effectiveK=min(execute 2, integrate 2, verify 2, tool 1) 的瓶颈是 tool）。",
  );
  assert.equal(dispatchLint({ ...campaign, policy: undefined }).length, 1, "policy 整体缺失同样按缺省 2");
});

test("dispatchLint/parallel_clamped: 独立单元数才是瓶颈时明确写独立单元只有 n", () => {
  const campaign = clampedCampaign({
    capacity: { execute: 4, integrate: 4, verify: 4, tool: 4 },
    profile: { topology: "mapReduce", concurrency: 2, effectiveK: 4 },
    policy: { maxParallel: 4 },
    plan: { independentUnits: 2 },
  });
  assert.deepEqual(dispatchLint(campaign), [{
    code: "parallel_clamped",
    message: "你要求最多 4 路，实际并发只有 2（独立单元只有 2）。",
  }]);
});

test("dispatchLint/parallel_clamped: 未夹（maxParallel <= concurrency）或单单元不提示", () => {
  assert.deepEqual(dispatchLint(clampedCampaign({
    profile: { topology: "mapReduce", concurrency: 2, effectiveK: 2 },
    policy: { maxParallel: 2 },
  })), []);
  assert.deepEqual(dispatchLint(clampedCampaign({
    profile: { topology: "mapReduce", concurrency: 4, effectiveK: 4 },
    capacity: { execute: 4, integrate: 4, verify: 4, tool: 4 },
    policy: { maxParallel: 3 },
    plan: { independentUnits: 9 },
  })), []);
  assert.deepEqual(dispatchLint(clampedCampaign({
    profile: { topology: "mapReduce", concurrency: 1, effectiveK: 1 },
    policy: { maxParallel: 6 },
    plan: { independentUnits: 1 },
  })), []);
  // 非法/缺字段静默，不抛错
  for (const bad of [undefined, null, "x", 7, {}, { profile: {} }, { profile: { concurrency: "2" } }, { profile: { concurrency: NaN }, policy: { maxParallel: 4 } }, { profile: { concurrency: 1 }, policy: { maxParallel: 4 } }, { profile: { concurrency: 1 }, policy: { maxParallel: 4 }, plan: { independentUnits: 1 } }]) {
    assert.deepEqual(dispatchLint(bad), [], JSON.stringify(bad));
  }
});

test("dispatchLint/parallel_clamped: maxParallel=1 永不提示", () => {
  const campaign = clampedCampaign({
    capacity: { execute: 4, integrate: 4, verify: 4, tool: 4 },
    profile: { topology: "mapReduce", concurrency: 1, effectiveK: 4 },
    policy: { maxParallel: 1 },
    plan: { independentUnits: 4 },
  });
  assert.deepEqual(dispatchLint(campaign), []);
  assert.equal(dispatchLint({ ...campaign, policy: { maxParallel: 1, canary: false } }).length, 0);
  // 显式 maxParallel 1 时即使缺 capacity/effectiveK 也不提示
  assert.deepEqual(dispatchLint({ profile: { concurrency: 1 }, policy: { maxParallel: 1 }, plan: { independentUnits: 5 } }), []);
});

test("dispatchLint/parallel_clamped: 设计性串行全部静默（topology/shared/coupling/continuous/r3）", () => {
  for (const topology of ["single", "smallCell", "serialWorkflow"]) {
    const campaign = clampedCampaign({
      topology,
      profile: { topology, concurrency: 1, effectiveK: 2 },
    });
    assert.deepEqual(dispatchLint(campaign), [], `profile.topology=${topology}`);
    const topOnly = clampedCampaign({
      topology,
      profile: { concurrency: 1, effectiveK: 2 },
    });
    assert.deepEqual(dispatchLint(topOnly), [], `campaign.topology=${topology}`);
  }
  // writeMode=shared：taskSpec / policy / 顶层任一存在都算
  for (const campaign of [
    clampedCampaign({ profile: { topology: "mapReduce", concurrency: 1, effectiveK: 2 }, taskSpec: { risk: "r1", writeMode: "shared" } }),
    clampedCampaign({ profile: { topology: "mapReduce", concurrency: 1, effectiveK: 2 }, policy: { maxParallel: 6, writeMode: "shared" } }),
    clampedCampaign({ profile: { topology: "mapReduce", concurrency: 1, effectiveK: 2 }, writeMode: "shared" }),
  ]) {
    assert.deepEqual(dispatchLint(campaign), [], "writeMode=shared");
  }
  // coupling=reciprocal / producerConsumer：taskSpec 或 policy
  for (const coupling of ["reciprocal", "producerConsumer"]) {
    assert.deepEqual(dispatchLint(clampedCampaign({
      profile: { topology: "mapReduce", concurrency: 1, effectiveK: 2 },
      taskSpec: { risk: "r1", writeMode: "partitioned", coupling },
    })), [], `taskSpec.coupling=${coupling}`);
    assert.deepEqual(dispatchLint(clampedCampaign({
      profile: { topology: "mapReduce", concurrency: 1, effectiveK: 2 },
      policy: { maxParallel: 6, coupling },
    })), [], `policy.coupling=${coupling}`);
  }
  // duration=continuous
  assert.deepEqual(dispatchLint(clampedCampaign({
    profile: { topology: "eventDriven", concurrency: 1, effectiveK: 2 },
    taskSpec: { risk: "r1", writeMode: "partitioned", coupling: "independent", duration: "continuous" },
  })), [], "continuous");
  // risk=r3
  assert.deepEqual(dispatchLint(clampedCampaign({
    profile: { topology: "mapReduce", concurrency: 1, effectiveK: 2 },
    taskSpec: { risk: "r3", writeMode: "partitioned", coupling: "independent", duration: "oneShot" },
  })), [], "r3");
  // 非设计性 coupling 不应被误判静默
  assert.ok(parallelOf(clampedCampaign({
    profile: { topology: "mapReduce", concurrency: 1, effectiveK: 2 },
    taskSpec: { risk: "r2", writeMode: "partitioned", coupling: "producerConsumerX", duration: "oneShot" },
  })));
});

test("dispatchLint: 最多两条，顺序 verify_unspecified → parallel_clamped，可同时出现", () => {
  const campaign = clampedCampaign({ verification: { mode: "unspecified" } });
  const advisories = dispatchLint(campaign);
  assert.equal(advisories.length, 2);
  assert.deepEqual(advisories.map((item) => item.code), ["verify_unspecified", "parallel_clamped"]);
  assert.equal(advisories[0].message, VERIFY_MESSAGE);
  assert.match(advisories[1].message, /^你要求最多 6 路，实际并发只有 2（effectiveK=min\(execute 4, integrate 4, verify 2, tool 4\) 的瓶颈是 verify）。$/);
  for (const item of advisories) assert.deepEqual(Object.keys(item), ["code", "message"]);
});

test("dispatchLint: 与真实 contracts.buildProfile 产出的 profile 对齐", () => {
  const spec = { independentUnits: 5, risk: "r1", writeMode: "partitioned", coupling: "independent", duration: "oneShot" };
  const { ok, profile, errors } = buildProfile(spec, { ...CAPACITY }, { maxParallel: 6, topology: "mapReduce" });
  assert.equal(ok, true, errors.join("; "));
  assert.equal(profile.concurrency, 2);
  assert.equal(profile.effectiveK, 2);
  const campaign = {
    topology: profile.topology,
    profile,
    capacity: { ...CAPACITY },
    policy: { maxParallel: 6, canary: true },
    plan: { independentUnits: 5 },
    taskSpec: spec,
    verification: { mode: "independent" },
    runtime: { capacity: { effectiveK: 10, limits: { ...CAPACITY } } },
  };
  assert.deepEqual(dispatchLint(campaign).map((item) => item.code), ["parallel_clamped"]);
  assert.equal(
    capacityLine(campaign),
    "并行：并发 2 · 计划 effectiveK 2=min(execute 4, integrate 4, verify 2, tool 4)（瓶颈 verify） · maxParallel 6 · canary 开 · 全局调度 effectiveK 10",
  );
  assert.deepEqual(dispatchFacts(campaign), { concurrency: 2, maxParallel: 6, effectiveK: 2, verificationMode: "independent" });
  // 设计性串行由 buildProfile 压到 concurrency=1，lint 同步静默
  const serial = buildProfile({ ...spec, writeMode: "shared" }, { ...CAPACITY }, { maxParallel: 6, topology: "mapReduce" });
  assert.equal(serial.profile.concurrency, 1);
  assert.deepEqual(dispatchLint({ ...campaign, profile: serial.profile, taskSpec: { ...spec, writeMode: "shared" } }), []);
});

// ---------------------------------------------------------------------------
// capacityLine
// ---------------------------------------------------------------------------

test("capacityLine: 范本、全局调度 effectiveK 仅在有限且不等时追加", () => {
  const base = clampedCampaign();
  assert.equal(
    capacityLine(base),
    "并行：并发 2 · 计划 effectiveK 2=min(execute 4, integrate 4, verify 2, tool 4)（瓶颈 verify） · maxParallel 6 · canary 开",
  );
  const withRuntime = (effectiveK) => ({ ...base, runtime: { capacity: { effectiveK } } });
  assert.equal(
    capacityLine(withRuntime(10)),
    "并行：并发 2 · 计划 effectiveK 2=min(execute 4, integrate 4, verify 2, tool 4)（瓶颈 verify） · maxParallel 6 · canary 开 · 全局调度 effectiveK 10",
  );
  assert.equal(capacityLine(withRuntime(2)).includes("全局调度"), false, "与计划相同不追加");
  assert.equal(capacityLine(withRuntime(0)), "并行：并发 2 · 计划 effectiveK 2=min(execute 4, integrate 4, verify 2, tool 4)（瓶颈 verify） · maxParallel 6 · canary 开 · 全局调度 effectiveK 0");
  for (const runtime of [undefined, null, {}, { capacity: null }, { capacity: {} }, { capacity: { effectiveK: null } }, { capacity: { effectiveK: "10" } }, { capacity: { effectiveK: Infinity } }]) {
    assert.equal(capacityLine({ ...base, runtime }).includes("全局调度"), false, JSON.stringify(runtime));
  }
});

test("capacityLine: canary 缺省开、false 关、true 开；maxParallel 缺省 2", () => {
  const base = clampedCampaign();
  const noPolicy = { ...base, policy: undefined };
  assert.equal(capacityLine(noPolicy), "并行：并发 2 · 计划 effectiveK 2=min(execute 4, integrate 4, verify 2, tool 4)（瓶颈 verify） · maxParallel 2 · canary 开");
  assert.equal(capacityLine({ ...base, policy: { maxParallel: 6, canary: false } }), "并行：并发 2 · 计划 effectiveK 2=min(execute 4, integrate 4, verify 2, tool 4)（瓶颈 verify） · maxParallel 6 · canary 关");
  assert.equal(capacityLine({ ...base, policy: { maxParallel: 6, canary: true } }).endsWith("canary 开"), true);
  assert.equal(capacityLine({ ...base, policy: {} }).includes("maxParallel 2 · canary 开"), true);
  assert.equal(capacityLine({ ...base, policy: { maxParallel: 1 } }).includes("maxParallel 1 · canary 开"), true);
});

test("capacityLine: 选最小项作瓶颈；profile/capacity 缺字段返回 null", () => {
  const base = clampedCampaign();
  const withCapacity = (capacity) => capacityLine({ ...base, capacity, profile: { ...base.profile, effectiveK: Math.min(...Object.values(capacity)) } });
  assert.match(withCapacity({ execute: 1, integrate: 4, verify: 4, tool: 4 }), /effectiveK 1=min\(execute 1, integrate 4, verify 4, tool 4\)（瓶颈 execute）/);
  assert.match(withCapacity({ execute: 4, integrate: 4, verify: 4, tool: 2 }), /effectiveK 2=min\(execute 4, integrate 4, verify 4, tool 2\)（瓶颈 tool）/);
  assert.match(withCapacity({ execute: 2, integrate: 2, verify: 2, tool: 2 }), /effectiveK 2=min\(execute 2, integrate 2, verify 2, tool 2\)（瓶颈 execute）/, "并列取公式中首个最小项");

  assert.equal(capacityLine(null), null);
  assert.equal(capacityLine(undefined), null);
  assert.equal(capacityLine({}), null);
  for (const campaign of [
    { ...base, profile: undefined },
    { ...base, profile: null },
    { ...base, profile: { concurrency: 2 } },
    { ...base, profile: { effectiveK: 2 } },
    { ...base, profile: { concurrency: "2", effectiveK: 2 } },
    { ...base, profile: { concurrency: 2, effectiveK: NaN } },
    { ...base, profile: { concurrency: Infinity, effectiveK: 2 } },
    { ...base, profile: { concurrency: 2, effectiveK: 2 }, capacity: undefined },
    { ...base, profile: { concurrency: 2, effectiveK: 2 }, capacity: { execute: 4, integrate: 4, verify: 2 } },
    { ...base, profile: { concurrency: 2, effectiveK: 2 }, capacity: { execute: 4, integrate: 4, verify: 2, tool: "4" } },
    { ...base, profile: { concurrency: 2, effectiveK: 2 }, capacity: { execute: 4, integrate: 4, verify: 2, tool: Infinity } },
  ]) {
    assert.equal(capacityLine(campaign), null);
  }
  // 兼容仅把四项放在 profile.capacity 的旧/测试形状
  const nested = clampedCampaign({ capacity: undefined, profile: { ...base.profile, capacity: { ...CAPACITY } } });
  assert.equal(capacityLine(nested), "并行：并发 2 · 计划 effectiveK 2=min(execute 4, integrate 4, verify 2, tool 4)（瓶颈 verify） · maxParallel 6 · canary 开");
});

// ---------------------------------------------------------------------------
// dispatchFacts
// ---------------------------------------------------------------------------

test("dispatchFacts: 完整快照给四字段；空 campaign 返回 null", () => {
  assert.equal(dispatchFacts(null), null);
  assert.equal(dispatchFacts(undefined), null);
  assert.equal(dispatchFacts("x"), null);
  const campaign = clampedCampaign();
  const facts = dispatchFacts(campaign);
  assert.deepEqual(facts, { concurrency: 2, maxParallel: 6, effectiveK: 2, verificationMode: "independent" });
  assert.equal(JSON.stringify(facts).includes("undefined"), false);
  assert.deepEqual(Object.keys(facts), ["concurrency", "maxParallel", "effectiveK", "verificationMode"]);
});

test("dispatchFacts: 缺字段为 null、maxParallel 缺省 2、非法 verificationMode 为 null", () => {
  assert.deepEqual(dispatchFacts({}), { concurrency: null, maxParallel: 2, effectiveK: null, verificationMode: null });
  assert.deepEqual(dispatchFacts({ profile: {}, policy: {}, verification: {} }), { concurrency: null, maxParallel: 2, effectiveK: null, verificationMode: null });
  for (const mode of ["independent", "lead-self", "unspecified"]) {
    assert.equal(dispatchFacts({ verification: { mode } }).verificationMode, mode);
  }
  for (const mode of [undefined, null, "", "other", 1, {}]) {
    assert.equal(dispatchFacts({ verification: { mode } }).verificationMode, null, JSON.stringify(mode));
  }
  assert.equal(dispatchFacts({ verification: null }).verificationMode, null);
  assert.equal(dispatchFacts({ policy: { maxParallel: 0 } }).maxParallel, 0);
  assert.equal(dispatchFacts({ policy: { maxParallel: null } }).maxParallel, 2);
  assert.equal(dispatchFacts({ profile: { concurrency: 0, effectiveK: 0 } }).effectiveK, 0);
  assert.equal(JSON.stringify(dispatchFacts({})), JSON.stringify({ concurrency: null, maxParallel: 2, effectiveK: null, verificationMode: null }));
});
