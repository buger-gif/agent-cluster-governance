/**
 * values-editor.test.js — 六条价值观的可编辑覆盖层：
 * 校验/运行期落盘/重启读回/下一次提示词生效/不回溯；以及 /api/state 与 /api/values 的契约与鉴权。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ROLE_VALUES_BUDGETS,
  VALUES_CORE_IDS,
  VALUES_CORE_ITEMS,
  defaultValuesCards,
  valuesCoreBlock,
  valuesRoleBlock,
} from "../lib/values-core.js";
import {
  VALUES_LIMITS,
  VALUES_STORE_FILE,
  defaultValueItems,
  loadValues,
  normalizeValuesItems,
  resetValues,
  saveValues,
} from "../lib/values-store.js";
import { nodePrompt } from "../lib/planner.js";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { PanelServer } from "../lib/server.js";
import { withTempDir } from "./fake-runner.mjs";

const TOKEN_HEADER = "x-agent-cluster-token";
const ROUTE = "/plugins/agent-cluster";

function customItems() {
  const items = defaultValueItems();
  items[0].name = "实事求真";
  items[0].core = "先证据，后结论";
  items[0].behaviors = ["写清事实与推断", "把回执贴出来"];
  items[0].counter = "拍脑袋定结论";
  items[1].core = "从零推演，不照抄";
  return items;
}

function makeEngine(dir) {
  return new ClusterEngine({ get: () => null }, {
    store: new LedgerStore(dir),
    runner: {},
    config: {},
    logger: () => {},
  });
}

function makeReq({ method = "GET", url = `${ROUTE}/api/state`, token, body } = {}) {
  const handlers = {};
  const headers = { host: "127.0.0.1:58103" };
  if (token) headers[TOKEN_HEADER] = token;
  const req = {
    method,
    url,
    headers,
    socket: { remoteAddress: "127.0.0.1" },
    handlers,
    on(event, fn) {
      handlers[event] = fn;
    },
  };
  if (method === "POST") {
    setImmediate(() => {
      if (body !== undefined) handlers.data?.(Buffer.from(JSON.stringify(body)));
      handlers.end?.();
    });
  }
  return req;
}

function makeRes() {
  return {
    statusCode: null,
    headers: null,
    body: "",
    writeHead(code, headers) {
      this.statusCode = code;
      this.headers = headers;
    },
    end(body) {
      this.body += body || "";
    },
  };
}

async function send(server, options) {
  const res = makeRes();
  await server.handle(makeReq({ ...options, token: options.token ?? server.token }), res);
  return { status: res.statusCode, payload: JSON.parse(res.body || "{}") };
}

test("values-core：六条默认卡片、默认块与自定义块——无凭据/PII 不入库句，无版本/日期噪声", () => {
  const defaults = defaultValuesCards();
  assert.deepEqual(defaults.map((item) => item.id), ["facts", "first-principles", "ownership", "integrity", "frugality", "retrospective"]);
  assert.deepEqual(VALUES_CORE_IDS, defaults.map((item) => item.id));
  assert.equal(defaults.length, 6);
  assert.notEqual(defaults[0].behaviors, defaultValuesCards()[0].behaviors, "每次返回可安全修改的副本");
  assert.ok(VALUES_CORE_ITEMS.every((item) => item.text && item.core && Array.isArray(item.behaviors) && item.counter));

  const plain = valuesCoreBlock();
  const defaultCardsBlock = valuesCoreBlock(defaults);
  for (const text of [plain, defaultCardsBlock, JSON.stringify(VALUES_CORE_ITEMS), JSON.stringify(defaults)]) {
    assert.doesNotMatch(text, /凭据\s*\/\s*PII|凭据\/PII|不入库/, "默认基线/默认卡片不得再出现凭据不入库句");
  }
  assert.match(plain, /【共同行为准则 · 全员基线】/);
  assert.ok(plain.length <= 900, "默认基线体量预算仍 900 字：" + plain.length);
  assert.match(plain, /实事求是——有据才说，错了就改/);
  assert.match(defaultCardsBlock, /可观察行为：/);
  assert.match(defaultCardsBlock, /反例：/);

  const custom = customItems();
  const block = valuesCoreBlock(custom);
  assert.match(block, /1\. 实事求真——先证据，后结论/);
  assert.match(block, /可观察行为：写清事实与推断 把回执贴出来/);
  assert.match(block, /反例：拍脑袋定结论/);
  assert.match(block, /2\. 第一性原理——从零推演，不照抄/);
  assert.ok(block.length <= VALUES_LIMITS.block);
  assert.doesNotMatch(block, /\bW\d+\b|_{2,}|20\d{2}-\d{2}-\d{2}|版本号|发布状态|热加载|审阅状态/, "自定义块不泄漏版本/日期/工单/发布流水");
  assert.ok(block.includes(plain.split("\n").pop()), "自定义块保留尾部通用动作句");

  for (const name of ["values.md", "SKILL.md"]) {
    const path = name === "values.md" ? "../skill/manuals/values.md" : "../skill/agent-cluster/SKILL.md";
    const text = readFileSync(new URL(path, import.meta.url), "utf8");
    assert.doesNotMatch(text, /凭据\s*\/\s*PII|PII\s*不入库|凭据[^\n]*不入库/, name + " 不得保留旧句");
  }
});

test("values-store：规范化校验（六 id、数量、长度、控制字符、空白折叠、总块上限、反例可空）", () => {
  const good = normalizeValuesItems(customItems());
  assert.equal(good.ok, true);
  assert.deepEqual(good.items.map((item) => item.id), VALUES_CORE_IDS, "规范化为固定 id 顺序");
  const swapped = customItems().reverse();
  assert.deepEqual(normalizeValuesItems(swapped).items.map((item) => item.id), VALUES_CORE_IDS, "乱序输入也归位");
  const blanky = customItems();
  blanky[0].name = "  实事求\n  求真  ";
  blanky[0].core = " 先\t证据，   后结论 ";
  blanky[0].behaviors[0] = " 写清   事实\n与推断 ";
  blanky[0].counter = "";
  const softened = normalizeValuesItems(blanky);
  assert.equal(softened.ok, true);
  assert.equal(softened.items[0].name, "实事求 求真");
  assert.equal(softened.items[0].core, "先 证据， 后结论");
  assert.equal(softened.items[0].behaviors[0], "写清 事实 与推断");
  assert.equal(softened.items[0].counter, "");
  const noCounter = customItems();
  delete noCounter[1].counter;
  assert.equal(normalizeValuesItems(noCounter).items[1].counter, "", "省略反例等价空字符串");
  const noBehaviors = customItems();
  noBehaviors[2].behaviors = [];
  assert.equal(normalizeValuesItems(noBehaviors).ok, true, "可观察行为允许 0–8 条");

  const cases = [
    ["非六条", (items) => items.slice(0, 5), /正好六条/],
    ["重复 id", (items) => { items[1].id = items[0].id; return items; }, /重复/],
    ["未知 id", (items) => { items[0].id = "unknown"; return items; }, /未知/],
    ["名称空", (items) => { items[0].name = "  "; return items; }, /名称必须是非空文本/],
    ["名称超长", (items) => { items[0].name = "名".repeat(VALUES_LIMITS.name + 1); return items; }, /名称最多 60 字/],
    ["核心句超长", (items) => { items[0].core = "句".repeat(VALUES_LIMITS.core + 1); return items; }, /核心句最多 160 字/],
    ["九条行为", (items) => { items[0].behaviors = Array.from({ length: 9 }, (_, i) => "行为" + i); return items; }, /最多 8 条/],
    ["行为超长", (items) => { items[0].behaviors[0] = "行".repeat(VALUES_LIMITS.behavior + 1); return items; }, /最多 400 字/],
    ["行为非文本", (items) => { items[0].behaviors[0] = 3; return items; }, /行为必须是文本数组|必须是非空文本/],
    ["行为为空", (items) => { items[0].behaviors[0] = " "; return items; }, /行为第 1 条必须是非空文本/],
    ["控制字符", (items) => { items[0].counter = "bad\u0000text"; return items; }, /控制字符/],
    ["反例超长", (items) => { items[0].counter = "反".repeat(VALUES_LIMITS.counter + 1); return items; }, /反例最多 160 字/],
    ["反例非文本", (items) => { items[0].counter = 7; return items; }, /反例必须是文本/],
    ["总块过长", (items) => {
      for (const item of items) item.behaviors = Array.from({ length: 8 }, () => "行".repeat(400));
      return items;
    }, /全文过长/],
  ];
  for (const [label, mutate, pattern] of cases) {
    const result = normalizeValuesItems(mutate(customItems()));
    assert.equal(result.ok, false, label + " 应被拒绝");
    assert.match(result.errors.join("；"), pattern, label + " 的错误应可读");
  }
  assert.equal(normalizeValuesItems({ items: customItems() }).ok, true, "接受 {items}");
  assert.equal(normalizeValuesItems(null).ok, false);
});

test("values-store：原子落盘 0600、缺失/损坏回退、默认值即清理、恢复默认幂等", () => {
  const { dir, cleanup } = withTempDir("agent-cluster-values-store-");
  try {
    assert.equal(loadValues(dir).source, "builtin");
    assert.deepEqual(loadValues(dir).items, defaultValueItems());
    assert.equal(saveValues(dir, customItems()).ok, true);
    const file = join(dir, VALUES_STORE_FILE);
    assert.equal(existsSync(file), true);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const lines = readFileSync(file, "utf8").trim().split("\n");
    assert.equal(lines[lines.length - 1], "}", "pretty JSON 原子写入文件末尾有换行");
    const payload = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(payload.version, 1);
    assert.equal(payload.items[0].name, "实事求真");
    assert.deepEqual(loadValues(dir).items, normalizeValuesItems(customItems()).items);
    assert.equal(loadValues(dir).source, "custom");
    assert.equal(loadValues(dir).corrupt, false);
    assert.equal(existsSync(join(dir, `.${VALUES_STORE_FILE}.${process.pid}`)) === false, true, "临时文件名前缀不被当作主文件");

    // 重新保存一份坏 JSON：回退内置，不抛错。
    writeFileSync(file, "{not json", "utf8");
    const corrupt = loadValues(dir);
    assert.equal(corrupt.source, "builtin");
    assert.equal(corrupt.corrupt, true);
    assert.deepEqual(corrupt.items, defaultValueItems());
    writeFileSync(file, JSON.stringify({ version: 1, items: customItems().slice(0, 5) }), "utf8");
    assert.equal(loadValues(dir).corrupt, true, "结构不合法的覆盖层也回退内置");

    // 保存与内置完全相同的值：相当于清理覆盖层。
    assert.equal(saveValues(dir, customItems()).ok, true);
    const cleared = saveValues(dir, defaultValueItems());
    assert.equal(cleared.ok, true);
    assert.equal(cleared.values.source, "builtin");
    assert.equal(existsSync(file), false);
    assert.equal(resetValues(dir).ok, true, "恢复默认幂等");
    assert.equal(resetValues(dir).values.source, "builtin");
    assert.equal(saveValues(null, customItems()).code, "values_dir_unavailable");
    assert.equal(resetValues(null).code, "values_dir_unavailable");

    // 写失败不返回内部路径。
    mkdirSync(file, { recursive: true });
    const failed = saveValues(dir, customItems());
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "values_write_failed");
    assert.ok(!failed.error.includes(dir) && !failed.error.includes(VALUES_STORE_FILE));
  } finally {
    cleanup();
  }
});

test("0046：nodePrompt 不再拼价值观基线；自定义卡经 valuesRoleBlock 角色短句生效", () => {
  const campaign = { id: "c1", objective: "验证价值观", constraints: [] };
  const node = { id: "u1", kind: "unit", title: "整理证据", status: "pending" };
  const plain = nodePrompt({ campaign, node, deps: [] });
  const custom = nodePrompt({ campaign, node, deps: [], values: customItems() });
  assert.equal(plain, custom, "nodePrompt 保留 values 兼容签名但不再消费（不再拼长基线）");
  assert.doesNotMatch(plain, /【共同行为准则 · 全员基线】/);
  assert.doesNotMatch(plain, /实事求是——有据才说，错了就改/);
  assert.doesNotMatch(custom, /实事求真——先证据，后结论/);
  assert.doesNotMatch(custom, /写清事实与推断 把回执贴出来/);

  // 价值观经 prompt.context 按角色注入短句块；自定义卡按 name/core 渲染，不渲 behaviors/反例。
  const builtin = valuesRoleBlock("worker");
  assert.match(builtin, /实事求是：有据才说，错了就改/);
  assert.ok(builtin.length <= ROLE_VALUES_BUDGETS.worker);
  const customBlock = valuesRoleBlock("worker", { cards: customItems() });
  assert.match(customBlock, /实事求真：先证据，后结论/);
  assert.match(customBlock, /诚信守界：红线不交易，签字不代劳/);
  assert.ok(customBlock.length <= ROLE_VALUES_BUDGETS.worker);
  assert.doesNotMatch(customBlock, /可观察行为|反例：|通用动作|写清事实与推断|拍脑袋定结论/);
});

test("engine：保存后下一次 valuesRoleBlock/prompt.context 生效；重启读回；旧块快照不被回溯；恢复默认回内置", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-values-engine-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    const roleBlock = (source) => valuesRoleBlock("projectOwner", { cards: source.valuesItemsForPrompt() });
    assert.equal(engine.valuesState().source, "builtin");
    assert.equal(engine.valuesItemsForPrompt(), undefined);
    const before = roleBlock(engine);
    assert.match(before, /实事求是：有据才说，错了就改/);
    assert.doesNotMatch(before, /实事求真/);

    const saved = engine.saveValues(customItems(), { actor: { id: "human:local" } });
    assert.equal(saved.ok, true);
    assert.equal(saved.values.source, "custom");
    assert.equal(engine.valuesState().source, "custom");
    assert.equal(existsSync(join(dir, VALUES_STORE_FILE)), true);
    const after = roleBlock(engine);
    assert.match(after, /实事求真：先证据，后结论/);
    assert.doesNotMatch(after, /反例：拍脑袋定结论/);
    assert.doesNotMatch(after, /可观察行为/);
    assert.equal(before.includes("实事求真"), false, "保存前已组装的角色块字符串保持原样");
    assert.match(before, /实事求是：有据才说，错了就改/);

    // 新的 engine 实例读同一运行期目录 → 仍是自定义覆盖；内置默认内容本身没被改。
    const reopened = makeEngine(dir);
    await reopened.init();
    assert.equal(reopened.valuesState().source, "custom");
    assert.deepEqual(reopened.valuesState().items, normalizeValuesItems(customItems()).items);
    assert.equal(defaultValueItems()[0].name, "实事求是");
    assert.match(roleBlock(reopened), /实事求真：先证据，后结论/);

    // 旧数组快照不被保存动作改动。
    const frozenItems = defaultValueItems();
    const frozenBlock = valuesCoreBlock(frozenItems);
    engine.saveValues(customItems());
    assert.equal(valuesCoreBlock(frozenItems), frozenBlock);

    const invalid = engine.saveValues(customItems().slice(0, 5));
    assert.equal(invalid.ok, false);
    assert.equal(invalid.status, 422);
    assert.equal(engine.valuesState().source, "custom", "失败不破坏已有覆盖");
    assert.match(roleBlock(engine), /实事求真：先证据，后结论/);

    const reset = engine.resetValues({ actor: { id: "human:local" } });
    assert.equal(reset.ok, true);
    assert.equal(reset.values.source, "builtin");
    assert.equal(existsSync(join(dir, VALUES_STORE_FILE)), false);
    assert.equal(engine.valuesItemsForPrompt(), undefined);
    const resetBlock = roleBlock(engine);
    assert.doesNotMatch(resetBlock, /实事求真：先证据，后结论/);
    assert.match(resetBlock, /实事求是：有据才说，错了就改/);
  } finally {
    cleanup();
  }
});

test("server：/api/state.values + POST /api/values 的鉴权、保存/失败/恢复契约", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-values-server-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    let saveCalls = 0;
    const originalSave = engine.saveValues.bind(engine);
    engine.saveValues = (...args) => { saveCalls += 1; return originalSave(...args); };
    const server = new PanelServer({
      ctx: { get: () => null },
      engine,
      config: { routePath: ROUTE },
      logger: () => {},
    });

    const initial = await send(server, { method: "GET", url: `${ROUTE}/api/state` });
    assert.equal(initial.status, 200);
    assert.equal(initial.payload.values.source, "builtin");
    assert.equal(initial.payload.values.items.length, 6);
    assert.equal(initial.payload.values.items[0].name, "实事求是");

    const noToken = makeRes();
    await server.handle(makeReq({
      method: "POST",
      url: `${ROUTE}/api/values`,
      body: { action: "save", items: customItems() },
    }), noToken);
    assert.equal(noToken.statusCode, 403, "写路由缺 token 拒绝");
    assert.equal(saveCalls, 0);

    // 连接层兜底可以读，但不能自证为已鉴权人类来写。
    const fallbackServer = new PanelServer({
      ctx: { get: (name) => (name === "connection" ? { requestRejection: () => undefined } : null) },
      engine,
      config: { routePath: ROUTE },
      logger: () => {},
    });
    const forged = makeRes();
    await fallbackServer.handle(makeReq({
      method: "POST",
      url: `${ROUTE}/api/values`,
      body: { action: "save", items: customItems(), by: "human", actor: { kind: "human", trust: "verified", origin: "panel" } },
    }), forged);
    assert.equal(forged.statusCode, 403);
    assert.equal(JSON.parse(forged.body).code, "values_write_requires_human");
    assert.equal(saveCalls, 0, "body 自证身份不得触达 engine");
    assert.equal((await send(server, { method: "GET", url: `${ROUTE}/api/state` })).payload.values.source, "builtin");

    const saved = await send(server, { method: "POST", url: `${ROUTE}/api/values`, body: { action: "save", items: customItems() } });
    assert.equal(saved.status, 200);
    assert.equal(saved.payload.ok, true);
    assert.equal(saved.payload.values.source, "custom");
    assert.equal(saved.payload.values.items[0].name, "实事求真");
    assert.equal(saveCalls, 1);
    const stateAfter = await send(server, { method: "GET", url: `${ROUTE}/api/state` });
    assert.equal(stateAfter.payload.values.source, "custom");
    assert.equal(stateAfter.payload.values.items[0].core, "先证据，后结论");
    assert.equal(existsSync(join(dir, VALUES_STORE_FILE)), true);

    const bad = await send(server, { method: "POST", url: `${ROUTE}/api/values`, body: { action: "save", items: customItems().slice(0, 5) } });
    assert.equal(bad.status, 422);
    assert.equal(bad.payload.ok, false);
    assert.equal(bad.payload.code, "invalid_values");
    assert.ok(Array.isArray(bad.payload.errors) && bad.payload.errors.length > 0);
    assert.ok(!bad.payload.error.includes(dir), "错误不回传运行期路径");
    assert.equal((await send(server, { method: "GET", url: `${ROUTE}/api/state` })).payload.values.items[0].name, "实事求真", "失败不破坏旧值");

    const unknown = await send(server, { method: "POST", url: `${ROUTE}/api/values`, body: { action: "nope" } });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.payload.code, "values_action_invalid");

    const reset = await send(server, { method: "POST", url: `${ROUTE}/api/values`, body: { action: "reset" } });
    assert.equal(reset.status, 200);
    assert.equal(reset.payload.values.source, "builtin");
    const finalState = await send(server, { method: "GET", url: `${ROUTE}/api/state` });
    assert.equal(finalState.payload.values.source, "builtin");
    assert.equal(finalState.payload.values.items[0].name, "实事求是");

    // 只读实例：状态可读，写被 503 拒绝。
    engine.readOnly = true;
    const readOnly = await send(server, { method: "POST", url: `${ROUTE}/api/values`, body: { action: "save", items: customItems() } });
    assert.equal(readOnly.status, 503);
    assert.equal(readOnly.payload.code, "state_read_only");
    engine.readOnly = false;
  } finally {
    cleanup();
  }
});
