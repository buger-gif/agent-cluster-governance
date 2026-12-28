/**
 * economy.test.js — 0015 §4.2 D 经营口径纯函数单测。
 *
 * 覆盖：0 分母、accepted/rejected/cancelled 计数、settled=三者之和、
 * delivered 不进 settled、tokens 只算 input+output、accepted-only/cancelled/all 口径、
 * 旧摘要/缺 tokens/非法值按 0、真实 engine.list() 的 completed+delivery.state=accepted 形状。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { economyView } from "../lib/economy.js";

function zeros() {
  return {
    version: 1,
    acceptance: { accepted: 0, rejected: 0, cancelled: 0, settled: 0 },
    tokens: { accepted: 0, cancelled: 0, all: 0 },
    tokensPerAccepted: { tokens: 0, accepted: 0 },
    cancelledTokenShare: { cancelled: 0, total: 0 },
  };
}

function assertAllIntegers(view) {
  const numbers = [
    view.version,
    ...Object.values(view.acceptance),
    ...Object.values(view.tokens),
    ...Object.values(view.tokensPerAccepted),
    ...Object.values(view.cancelledTokenShare),
  ];
  for (const n of numbers) assert.equal(typeof n, "number");
  for (const [key, n] of Object.entries({ ...view.acceptance, ...view.tokens })) {
    assert.equal(Number.isInteger(n), true, `${key} 应为整数（分子分母保留整数，不在投影里除）`);
  }
}

test("economyView: 无输入/空列表返回全 0 结构（version=1），不抛错", () => {
  assert.deepEqual(economyView([]), zeros());
  assert.deepEqual(economyView(undefined), zeros());
  assert.deepEqual(economyView(null), zeros());
  assert.deepEqual(economyView("not-an-array"), zeros());
  assert.deepEqual(economyView({}), zeros());
  assertAllIntegers(economyView([]));
});

test("economyView: accepted/rejected/cancelled 计数，settled 只等于三者之和", () => {
  const view = economyView([
    { status: "accepted", tokens: { input: 1, output: 1 } },
    { status: "accepted", tokens: { input: 2, output: 2 } },
    { status: "rejected", tokens: { input: 3, output: 3 } },
    { status: "cancelled", tokens: { input: 4, output: 4 } },
    // delivered 待人类委托人验收：不进分母、不计数
    { status: "delivered", tokens: { input: 10, output: 10 } },
    // completed/blocked/running/paused 等未结算单不进分母
    { status: "completed", tokens: { input: 10, output: 10 } },
    { status: "blocked", tokens: { input: 10, output: 10 } },
    { status: "running", tokens: { input: 10, output: 10 } },
    { status: "paused", tokens: { input: 10, output: 10 } },
  ]);
  assert.deepEqual(view.acceptance, { accepted: 2, rejected: 1, cancelled: 1, settled: 4 });
  assert.deepEqual(view.tokens, { accepted: 6, cancelled: 8, all: 6 + 6 + 8 + 20 * 5 });
  assert.deepEqual(view.tokensPerAccepted, { tokens: 6, accepted: 2 });
  assert.deepEqual(view.cancelledTokenShare, { cancelled: 8, total: 120 });
  assert.equal(view.version, 1);
  assert.deepEqual(Object.keys(view), ["version", "acceptance", "tokens", "tokensPerAccepted", "cancelledTokenShare"]);
  assertAllIntegers(view);
});

test("economyView: 0 分母 — 仅 delivered/running 时 settled=0、accepted=0、各项分子分母均存在为 0/原值", () => {
  const onlyDelivered = economyView([
    { status: "delivered", tokens: { input: 10, output: 20 } },
    { status: "running" },
  ]);
  assert.deepEqual(onlyDelivered.acceptance, { accepted: 0, rejected: 0, cancelled: 0, settled: 0 });
  assert.deepEqual(onlyDelivered.tokens, { accepted: 0, cancelled: 0, all: 30 });
  assert.deepEqual(onlyDelivered.tokensPerAccepted, { tokens: 0, accepted: 0 });
  assert.deepEqual(onlyDelivered.cancelledTokenShare, { cancelled: 0, total: 30 });

  assert.deepEqual(economyView([
    { status: "delivered", tokens: { input: 10, output: 0 } },
  ]), {
    version: 1,
    acceptance: { accepted: 0, rejected: 0, cancelled: 0, settled: 0 },
    tokens: { accepted: 0, cancelled: 0, all: 10 },
    tokensPerAccepted: { tokens: 0, accepted: 0 },
    cancelledTokenShare: { cancelled: 0, total: 10 },
  });
});

test("economyView: 仅 cancelled — settled 含取消、accepted=0 时每验收单 token 为 0/accepted，取消 token 占比 100%", () => {
  const view = economyView([
    { status: "cancelled", tokens: { input: 7, output: 3 } },
    { status: "cancelled", tokens: { input: 5 } },
  ]);
  assert.deepEqual(view.acceptance, { accepted: 0, rejected: 0, cancelled: 2, settled: 2 });
  assert.deepEqual(view.tokens, { accepted: 0, cancelled: 15, all: 15 });
  assert.deepEqual(view.tokensPerAccepted, { tokens: 0, accepted: 0 });
  assert.deepEqual(view.cancelledTokenShare, { cancelled: 15, total: 15 });
});

test("economyView: 仅 rejected 也进 settled；rejected 的 token 只进 all，不进 accepted/cancelled", () => {
  const view = economyView([
    { status: "rejected", tokens: { input: 40, output: 2 } },
  ]);
  assert.deepEqual(view.acceptance, { accepted: 0, rejected: 1, cancelled: 0, settled: 1 });
  assert.deepEqual(view.tokens, { accepted: 0, cancelled: 0, all: 42 });
  assert.deepEqual(view.tokensPerAccepted, { tokens: 0, accepted: 0 });
  assert.deepEqual(view.cancelledTokenShare, { cancelled: 0, total: 42 });
});

test("economyView: tokensPerAccepted 只用已验收单的节点 token；cancelledTokenShare 用全部单节点 token", () => {
  const view = economyView([
    { status: "accepted", tokens: { input: 100, output: 50 } },
    { status: "accepted", tokens: { input: 0, output: 30 } },
    { status: "rejected", tokens: { input: 500, output: 0 } },
    { status: "cancelled", tokens: { input: 20, output: 5 } },
    { status: "delivered", tokens: { input: 1000, output: 0 } },
    { status: "completed", tokens: { input: 7, output: 8 } },
  ]);
  assert.deepEqual(view.acceptance, { accepted: 2, rejected: 1, cancelled: 1, settled: 4 });
  assert.equal(view.tokens.accepted, 180);
  assert.equal(view.tokens.cancelled, 25);
  assert.equal(view.tokens.all, 180 + 500 + 25 + 1000 + 15);
  assert.deepEqual(view.tokensPerAccepted, { tokens: 180, accepted: 2 });
  assert.deepEqual(view.cancelledTokenShare, { cancelled: 25, total: 1720 });
  assertAllIntegers(view);
});

test("economyView: 旧摘要缺 tokens / tokens 为 null / 缺 input 或 output 按 0 累加", () => {
  const view = economyView([
    { status: "accepted" },
    { status: "accepted", tokens: null },
    { status: "accepted", tokens: {} },
    { status: "accepted", tokens: { input: 3 } },
    { status: "accepted", tokens: { output: 4 } },
    { status: "cancelled" },
    { status: "cancelled", tokens: { input: 0, output: 0 } },
    { status: "delivered" },
    null,
    undefined,
    "bad",
  ]);
  assert.deepEqual(view.acceptance, { accepted: 5, rejected: 0, cancelled: 2, settled: 7 });
  assert.deepEqual(view.tokens, { accepted: 7, cancelled: 0, all: 7 });
  assert.deepEqual(view.tokensPerAccepted, { tokens: 7, accepted: 5 });
  assert.deepEqual(view.cancelledTokenShare, { cancelled: 0, total: 7 });
});

test("economyView: 负数/NaN/Infinity/字符串 token 不算非负有限数，按 0 处理且不污染累计", () => {
  const view = economyView([
    { status: "accepted", tokens: { input: 10, output: 5 } },
    { status: "accepted", tokens: { input: -100, output: NaN } },
    { status: "accepted", tokens: { input: Infinity, output: "20" } },
    { status: "accepted", tokens: { input: null, output: undefined } },
    { status: "accepted", tokens: { input: 2.5, output: 1.5 } },
    { status: "cancelled", tokens: { input: -1, output: "x" } },
    { status: "delivered", tokens: { input: { value: 999 }, output: Infinity } },
  ]);
  assert.deepEqual(view.acceptance, { accepted: 5, rejected: 0, cancelled: 1, settled: 6 });
  assert.deepEqual(view.tokens, { accepted: 19, cancelled: 0, all: 19 });
  assert.deepEqual(view.tokensPerAccepted, { tokens: 19, accepted: 5 });
  assert.deepEqual(view.cancelledTokenShare, { cancelled: 0, total: 19 });
});

test("economyView: 真实 engine.list() 形状 — completed+delivery.state=accepted 计入、planned+delivery.state=rejected 计入、delivered 不计入", () => {
  const summaries = [
    // 人类委托人验收通过：campaign.status 落回 completed，delivery 记录 accepted
    { id: "c1", status: "completed", delivery: { state: "accepted" }, deliveryState: "accepted", tokens: { input: 30, output: 12 } },
    // 人类委托人驳回：campaign.status 回到 planned，delivery 记录 rejected
    { id: "c2", status: "planned", delivery: { state: "rejected" }, deliveryState: "rejected", tokens: { input: 50, output: 0 } },
    // 已交付待人类委托人验收：不进 settled
    { id: "c3", status: "delivered", delivery: { state: "delivered" }, deliveryState: "delivered", tokens: { input: 100, output: 100 } },
    // 已取消
    { id: "c4", status: "cancelled", delivery: { state: "cancelled" }, deliveryState: "cancelled", tokens: { input: 5, output: 5 } },
    // 执行中/已完成但未验收：不进 settled
    { id: "c5", status: "completed", delivery: { state: "working" }, deliveryState: "working", tokens: { input: 1, output: 1 } },
    { id: "c6", status: "running", tokens: { input: 2, output: 2 } },
  ];
  const view = economyView(summaries);
  assert.deepEqual(view.acceptance, { accepted: 1, rejected: 1, cancelled: 1, settled: 3 });
  assert.deepEqual(view.tokens, { accepted: 42, cancelled: 10, all: 42 + 50 + 200 + 10 + 2 + 4 });
  assert.deepEqual(view.tokensPerAccepted, { tokens: 42, accepted: 1 });
  assert.deepEqual(view.cancelledTokenShare, { cancelled: 10, total: 308 });
  // 只有 delivery 嵌套字段、没有 deliveryState 展平时同样识别；status=cancelled 优先归取消
  assert.deepEqual(economyView([
    { status: "completed", delivery: { state: "accepted" }, tokens: { input: 1, output: 1 } },
    { status: "planned", delivery: { state: "rejected" }, tokens: { input: 1, output: 1 } },
    { status: "cancelled", deliveryState: "rejected", tokens: { input: 1, output: 1 } },
  ]).acceptance, { accepted: 1, rejected: 1, cancelled: 1, settled: 3 });
  // 只是持久摘要 completed（无 delivery 投影）不得猜成已验收
  assert.deepEqual(economyView([{ status: "completed", tokens: { input: 5, output: 5 } }]).acceptance,
    { accepted: 0, rejected: 0, cancelled: 0, settled: 0 });
});

test("economyView: 纯函数 — 不改写入参、不依赖调用顺序、结果可 JSON 序列化", () => {
  const input = [
    { id: "a", status: "accepted", tokens: { input: 10, output: 5 }, extra: { nested: true } },
    { id: "b", status: "cancelled", tokens: { input: 1, output: 1 } },
    { id: "c", status: "delivered" },
  ];
  const before = JSON.stringify(input);
  const first = economyView(input);
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(economyView(input), first);
  assert.deepEqual(economyView([...input].reverse()), { ...first, tokens: { ...first.tokens } });
  assert.deepEqual(JSON.parse(JSON.stringify(first)), first);
  // 空输入的新对象互不共享引用
  const a = economyView([]);
  const b = economyView([]);
  a.acceptance.accepted = 99;
  assert.equal(b.acceptance.accepted, 0);
});
