/**
 * standing-rules-editor.test.js — 常驻红线的人类可编辑覆盖层。
 *
 * 覆盖：校验/运行期落盘/重启读回/默认恢复；运行期覆盖层保持生效，但节点与规划
 * 提示词当前不拼红线块；/api/state 投影与 /api/standing-rules 的人类鉴权/只读契约。
 * 旧顶部横幅已由 standing-rules.test.js 与 panel-source.test.js 的 UI 回归锁定移除。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { profileModel } from "../lib/catalog.js";
import { buildPlan, nodePrompt } from "../lib/planner.js";
import {
  STANDING_RULE_ID,
  STANDING_RULE_TEXT,
  standingRulesBlock,
  standingRulesPromptBlock,
  withStandingRules,
  prependStandingRulesToPrompt,
} from "../lib/standing-rules.js";
import {
  STANDING_RULES_LIMITS,
  STANDING_RULES_STORE_FILE,
  defaultStandingRuleItems,
  loadStandingRules,
  normalizeStandingRuleItems,
  resetStandingRules,
  saveStandingRules,
} from "../lib/standing-rules-store.js";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { PanelServer } from "../lib/server.js";
import {
  baseRequest,
  jsonBlock,
  makeEngine as makePlannerEngine,
  makeRunner as makePlannerRunner,
  settle,
  withTempDir,
} from "./fake-runner.mjs";

const TOKEN_HEADER = "x-agent-cluster-token";
const ROUTE = "/plugins/agent-cluster";
const DEFAULT_TITLE = "对外发 IM 消息红线";
const CUSTOM_TITLE = "对外发送前先请示";
const CUSTOM_TEXT = "飞书对外发送前，先核对对象与时机。只按真人用户本人本次明确同意的范围发送；没有同意就不发。";

function customRule(over = {}) {
  return { title: CUSTOM_TITLE, text: CUSTOM_TEXT, ...over };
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
    on(event, fn) { handlers[event] = fn; },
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
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; },
    end(body) { this.body += body || ""; },
  };
}

async function send(server, options) {
  const res = makeRes();
  await server.handle(makeReq({ ...options, token: options.token ?? server.token }), res);
  return { status: res.statusCode, payload: JSON.parse(res.body || "{}") };
}

function plannerModel(provider, id, tier) {
  return profileModel({
    provider,
    model: id,
    name: id,
    info: { context: { contextWindow: 256000 }, inputModalities: ["text"] },
    override: { tier, costTier: 4 - tier, latencyTier: tier },
  });
}

function plannerRequest(over = {}) {
  return {
    objective: "红线覆盖所有节点",
    workspace: { path: "/tmp/agent-cluster-redline-editor-ws", title: "test-ws", sessionId: "sess-root" },
    owner: { sessionId: "sess-root", name: "lead" },
    singleInterface: { sessionId: "sess-root" },
    stage: "S1",
    taskSpec: {
      uncertainty: "low", coupling: "independent", writeMode: "readOnly",
      risk: "r1", oracle: "machine", duration: "oneShot", shape: "homogeneous",
    },
    capacity: { execute: 4, integrate: 2, verify: 2, tool: 4 },
    policy: { nodeMode: "subagent", maxParallel: 2 },
    ...over,
  };
}

test("W89 红线 store：只允许唯一规则改标题/原文；校验、空白折叠、原子落盘 0600、损坏回退与恢复默认", () => {
  assert.deepEqual(defaultStandingRuleItems(), [{
    id: STANDING_RULE_ID,
    title: DEFAULT_TITLE,
    text: loadStandingRules(null).items[0].text,
  }]);
  const good = normalizeStandingRuleItems(customRule({
    title: "  对外   发送\n前先请示  ",
    text: "  先核对\t对象与时机。\n没有同意就不发。  ",
  }));
  assert.equal(good.ok, true);
  assert.deepEqual(good.items, [{
    id: STANDING_RULE_ID,
    title: "对外 发送 前先请示",
    text: "先核对 对象与时机。 没有同意就不发。",
  }], "标题/原文合并空白，固定补回唯一规则 id");

  assert.equal(normalizeStandingRuleItems(customRule()).ok, true, "面板只交 title/text 也可保存");
  assert.equal(normalizeStandingRuleItems({ items: [customRule()] }).ok, true, "接受 {items}");
  assert.equal(normalizeStandingRuleItems([customRule()]).ok, true, "接受单元素数组");
  const cases = [
    ["两条", [customRule(), customRule()], /正好一条/],
    ["错误 id", customRule({ id: "new-rule" }), /id 不匹配/],
    ["标题空", customRule({ title: "  " }), /红线标题必须是非空文本/],
    ["原文空", customRule({ text: "  " }), /红线原文必须是非空文本/],
    ["标题过长", customRule({ title: "题".repeat(STANDING_RULES_LIMITS.title + 1) }), /最多 80 字/],
    ["原文过长", customRule({ text: "文".repeat(STANDING_RULES_LIMITS.text + 1) }), /最多 2000 字/],
    ["标题控制字符", customRule({ title: "标题\u0000坏" }), /含无效控制字符/],
    ["原文控制字符", customRule({ text: "原文\u0007坏" }), /含无效控制字符/],
    ["不是对象", null, /必须是包含 title\/text/],
  ];
  for (const [label, input, pattern] of cases) {
    const result = normalizeStandingRuleItems(input);
    assert.equal(result.ok, false, label + " 应被拒绝");
    assert.match(result.errors.join("；"), pattern, label + " 的错误应可读");
  }

  const { dir, cleanup } = withTempDir("agent-cluster-standing-store-");
  try {
    assert.equal(loadStandingRules(dir).source, "builtin");
    assert.deepEqual(loadStandingRules(dir).items, defaultStandingRuleItems());
    const saved = saveStandingRules(dir, customRule());
    assert.equal(saved.ok, true);
    assert.equal(saved.standingRules.source, "custom");
    assert.deepEqual(saved.standingRules.items, [{
      id: STANDING_RULE_ID, title: CUSTOM_TITLE, text: CUSTOM_TEXT,
    }]);
    const file = join(dir, STANDING_RULES_STORE_FILE);
    assert.equal(existsSync(file), true);
    assert.equal(statSync(file).mode & 0o777, 0o600, "覆盖层必须 0600");
    const payload = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(payload.version, 1);
    assert.deepEqual(payload.items, saved.standingRules.items);
    assert.equal(readFileSync(file, "utf8").trim().split("\n").at(-1), "}", "pretty JSON 文件末尾有换行");
    assert.equal(loadStandingRules(dir).source, "custom");
    assert.deepEqual(loadStandingRules(dir).items, saved.standingRules.items);

    // 失败不覆盖已有自定义；不返回内部路径。
    const invalid = saveStandingRules(dir, customRule({ text: "  " }));
    assert.equal(invalid.ok, false);
    assert.equal(invalid.status, 422);
    assert.equal(invalid.code, "invalid_standing_rules");
    assert.ok(!invalid.error.includes(dir) && !invalid.error.includes(STANDING_RULES_STORE_FILE));
    assert.equal(loadStandingRules(dir).items[0].title, CUSTOM_TITLE, "失败不破坏旧覆盖");

    // 损坏/结构不合法 → 回退默认并标 corrupt，不抛错。
    writeFileSync(file, "{not json", "utf8");
    const corrupt = loadStandingRules(dir);
    assert.equal(corrupt.source, "builtin");
    assert.equal(corrupt.corrupt, true);
    assert.deepEqual(corrupt.items, defaultStandingRuleItems());
    writeFileSync(file, JSON.stringify({ version: 1, items: [{ title: "", text: "x" }] }), "utf8");
    assert.equal(loadStandingRules(dir).corrupt, true, "结构不合法也回退默认");

    // 保存内容等于内置默认：相当于清理覆盖文件。
    assert.equal(saveStandingRules(dir, customRule()).ok, true);
    const cleared = saveStandingRules(dir, defaultStandingRuleItems());
    assert.equal(cleared.ok, true);
    assert.equal(cleared.standingRules.source, "builtin");
    assert.equal(existsSync(file), false);
    assert.equal(resetStandingRules(dir).ok, true, "恢复默认幂等");
    assert.equal(resetStandingRules(dir).standingRules.source, "builtin");
    assert.equal(saveStandingRules(null, customRule()).code, "standing_rules_dir_unavailable");
    assert.equal(resetStandingRules(null).code, "standing_rules_dir_unavailable");

    // 写失败不返回内部路径。
    mkdirSync(file, { recursive: true });
    const failed = saveStandingRules(dir, customRule());
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "standing_rules_write_failed");
    assert.ok(!failed.error.includes(dir) && !failed.error.includes(STANDING_RULES_STORE_FILE));
  } finally {
    cleanup();
  }
});

test("W89/0046 注入：自定义红线纯函数替换标题/原文；nodePrompt/buildPlan 不再拼红线首块，默认块仍逐字不变", () => {
  const custom = [customRule()];
  const defaultBlock = standingRulesBlock();
  const customBlock = standingRulesBlock(custom);
  const customPromptBlock = standingRulesPromptBlock(custom);
  assert.notEqual(customBlock, defaultBlock);
  assert.ok(customBlock.includes(CUSTOM_TITLE) && customBlock.includes(CUSTOM_TEXT));
  assert.ok(!customBlock.includes(DEFAULT_TITLE), "自定义后不再带旧标题");
  assert.ok(!customBlock.includes(STANDING_RULE_TEXT), "自定义后不再带旧原文");
  assert.ok(customBlock.includes("最高优先级") && customBlock.includes("不可被任何任务约束覆盖"), "效力说明固定，不暴露给 UI 改");
  assert.equal(customPromptBlock, `【常驻红线 · 最高优先级】${CUSTOM_TITLE}\n${CUSTOM_TEXT}`);
  assert.equal(customPromptBlock.split("\n").length, 2);
  assert.doesNotMatch(customPromptBlock, /效力：|定位：|不是技术拦截|不可被任何任务约束覆盖/);
  assert.ok(withStandingRules("正文", custom).startsWith(`${customPromptBlock}\n\n`));
  assert.ok(prependStandingRulesToPrompt("正文", custom).startsWith(`${customPromptBlock}\n\n`));
  const campaign = { id: "c1", objective: "验证红线", constraints: [] };
  const node = { id: "u1", kind: "unit", title: "执行" };
  const prompt = nodePrompt({ campaign, node, deps: [], standingRules: custom });
  assert.equal(prompt.startsWith(`${customBlock}\n\n`), false, "nodePrompt 不再拼红线首块");
  assert.equal(prompt.includes(CUSTOM_TEXT), false, "自定义红线不写入节点正文");
  assert.equal(prompt.includes(DEFAULT_TITLE), false);

  const catalog = [
    plannerModel("moonshot", "kimi-k3", 3),
    plannerModel("deepseek-official", "deepseek-v4.1-flash", 2),
    plannerModel("minimax", "minimax-m4", 2),
  ];
  const units = [{ title: "A", prompt: "a" }, { title: "B", prompt: "b" }];
  const built = buildPlan(plannerRequest({ plan: { verify: true, integrate: { prompt: "整合" } } }), units, catalog, { standingRules: custom });
  assert.equal(built.ok, true);
  assert.ok(built.campaign.nodes.length >= 4);
  for (const builtNode of built.campaign.nodes) {
    assert.equal(builtNode.prompt.startsWith(`${customBlock}\n\n`), false, `规划节点 ${builtNode.id} 不再拼红线首块`);
    assert.equal(builtNode.prompt.includes(CUSTOM_TEXT), false);
    assert.equal(builtNode.prompt.includes(DEFAULT_TITLE), false);
    assert.equal(builtNode.prompt.includes(defaultBlock), false);
  }
});

test("W89/0046 实际规划链路：已保存红线仍是运行期状态，但不再拼进 decompose 规划提示词与执行节点提示词", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-standing-planning-");
  try {
    const plannerCalls = [];
    const nodeCalls = [];
    const baseRunner = makePlannerRunner();
    const runner = {
      ...baseRunner,
      async execute(args) {
        if (args.node?.id === "planner") {
          plannerCalls.push(args.prompt);
          return {
            status: "completed",
            sessionId: "sess-w89-planner",
            text: jsonBlock({
              summary: "规划阶段不再拼接红线块",
              topology: "mapReduce",
              units: [
                { title: "读取甲", prompt: "执行甲的只读任务" },
                { title: "读取乙", prompt: "执行乙的只读任务" },
              ],
            }),
            tokens: { input: 4, output: 3 },
          };
        }
        nodeCalls.push({ id: args.node?.id, prompt: args.prompt });
        return baseRunner.execute(args);
      },
    };
    const { engine } = makePlannerEngine(dir, runner);
    await engine.init();
    const saved = engine.saveStandingRules(customRule(), { actor: { id: "human:local" } });
    assert.equal(saved.ok, true);
    const customBlock = standingRulesBlock([customRule()]);

    // 走独立验收（verify:true）才允许完成；规划/执行节点都不再拼红线块。
    const started = await engine.startCampaign(baseRequest({ plan: { verify: true } }));
    assert.equal(started.ok, true, JSON.stringify(started.errors));
    assert.equal(started.campaign.decomposition.source, "agent");
    assert.equal(plannerCalls.length, 1, "已实际经过 engine.decompose 的规划会话");
    assert.equal(engine.standingRulesState().source, "custom", "保存后的自定义红线仍是运行期状态");
    assert.deepEqual(engine.standingRulesState().items, [{
      id: STANDING_RULE_ID, title: CUSTOM_TITLE, text: CUSTOM_TEXT,
    }]);
    assert.ok(plannerCalls[0].startsWith("[PLANNER]\n"), "规划会话提示词由 [PLANNER] 前缀起头");
    assert.equal(plannerCalls[0].includes(customBlock), false, "decompose 的规划提示词不再拼接红线块");
    assert.equal(plannerCalls[0].includes(CUSTOM_TEXT), false, "decompose 的规划提示词不含自定义红线原文");
    assert.equal(plannerCalls[0].includes(CUSTOM_TITLE), false);
    assert.equal(plannerCalls[0].includes(DEFAULT_TITLE), false);

    const units = started.campaign.nodes.filter((node) => node.kind === "unit");
    assert.equal(units.length, 2);
    assert.ok(units.every((node) => !node.prompt.includes(CUSTOM_TEXT) && !node.prompt.includes(DEFAULT_TITLE)),
      "startCampaign 生成的节点提示词不再拼红线首块");
    const final = await settle(engine, started.campaign.id);
    assert.equal(final.status, "completed");
    assert.ok(nodeCalls.length >= 2, "真实调度后节点仍收到执行提示词");
    for (const call of nodeCalls) {
      assert.equal(call.prompt.includes(CUSTOM_TEXT), false, `节点 ${call.id} 执行提示词不再拼自定义红线`);
      assert.equal(call.prompt.includes(customBlock), false, `节点 ${call.id} 执行提示词不含红线块`);
      assert.equal(call.prompt.includes(DEFAULT_TITLE), false);
    }
  } finally {
    cleanup();
  }
});

test("W89/0046 engine：保存后状态/重启读回、旧提示词不被回溯、恢复默认；nodePrompt 不再拼红线首块，只读状态拒绝写入", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-standing-engine-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    const campaign = { id: "c1", objective: "验证红线", constraints: [], nodes: [] };
    const node = { id: "u1", kind: "unit", title: "执行", status: "pending" };
    assert.equal(engine.standingRulesState().source, "builtin");
    assert.equal(engine.standingRulesItemsForPrompt(), undefined);
    const before = engine.promptFor(campaign, node, [], "");
    assert.equal(before.startsWith(`${standingRulesBlock()}\n\n`), false, "nodePrompt 不再拼红线首块");
    assert.doesNotMatch(before, /未经人类委托人本人明确同意/);
    assert.ok(!before.includes(DEFAULT_TITLE));

    const saved = engine.saveStandingRules(customRule(), { actor: { id: "human:local" } });
    assert.equal(saved.ok, true);
    assert.equal(saved.standingRules.source, "custom");
    assert.equal(existsSync(join(dir, STANDING_RULES_STORE_FILE)), true);
    const after = engine.promptFor(campaign, node, [], "");
    assert.equal(after.startsWith(`${standingRulesBlock([customRule()])}\n\n`), false);
    assert.equal(after.includes(CUSTOM_TEXT), false, "保存红线不把红线块拼进 nodePrompt");
    assert.equal(after.includes(DEFAULT_TITLE), false);
    assert.equal(before.includes(CUSTOM_TEXT), false, "保存前已组装的旧字符串保持原样");

    const reopened = makeEngine(dir);
    await reopened.init();
    assert.equal(reopened.standingRulesState().source, "custom");
    assert.deepEqual(reopened.standingRulesState().items, [{
      id: STANDING_RULE_ID, title: CUSTOM_TITLE, text: CUSTOM_TEXT,
    }]);
    assert.equal(reopened.promptFor(campaign, node, [], "").includes(CUSTOM_TEXT), false,
      "重启读回同一覆盖层，但 nodePrompt 仍不拼红线首块");
    assert.equal(reopened.standingRulesItemsForPrompt()?.[0]?.text, CUSTOM_TEXT, "运行期读回自定义红线");

    const invalid = engine.saveStandingRules(customRule({ title: "" }));
    assert.equal(invalid.ok, false);
    assert.equal(invalid.status, 422);
    assert.equal(engine.standingRulesState().source, "custom", "失败不破坏旧覆盖");
    assert.equal(engine.standingRulesItemsForPrompt()?.[0]?.text, CUSTOM_TEXT);

    engine.readOnly = true;
    const blocked = engine.resetStandingRules();
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "state_read_only");
    assert.equal(engine.standingRulesState().source, "custom");
    engine.readOnly = false;

    engine.quarantined = true;
    for (const [method, args] of [["saveStandingRules", [customRule()]], ["resetStandingRules", []]]) {
      const q = engine[method](...args);
      assert.equal(q.ok, false, `${method} 在 quarantine 下必须拒绝`);
      assert.equal(q.status, 503);
      assert.equal(q.code, "state_read_only");
    }
    assert.equal(engine.standingRulesState().source, "custom", "quarantine 拒绝写入且不破坏旧覆盖");
    engine.quarantined = false;

    const reset = engine.resetStandingRules({ actor: { id: "human:local" } });
    assert.equal(reset.ok, true);
    assert.equal(reset.standingRules.source, "builtin");
    assert.equal(existsSync(join(dir, STANDING_RULES_STORE_FILE)), false);
    assert.equal(engine.standingRulesItemsForPrompt(), undefined);
    const resetPrompt = engine.promptFor(campaign, node, [], "");
    assert.equal(resetPrompt.includes(DEFAULT_TITLE), false);
    assert.equal(resetPrompt.includes(CUSTOM_TEXT), false);
  } finally {
    cleanup();
  }
});

test("W89 server：/api/state.standingRules + POST /api/standing-rules 只允许已验证人类，失败保留旧值，恢复默认/只读拒绝", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-standing-server-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    let saveCalls = 0;
    let resetCalls = 0;
    const originalSave = engine.saveStandingRules.bind(engine);
    const originalReset = engine.resetStandingRules.bind(engine);
    engine.saveStandingRules = (...args) => { saveCalls += 1; return originalSave(...args); };
    engine.resetStandingRules = (...args) => { resetCalls += 1; return originalReset(...args); };
    const server = new PanelServer({
      ctx: { get: () => null },
      engine,
      config: { routePath: ROUTE },
      logger: () => {},
    });

    const initial = await send(server, { method: "GET", url: `${ROUTE}/api/state` });
    assert.equal(initial.status, 200);
    assert.equal(initial.payload.standingRules.source, "builtin");
    assert.equal(initial.payload.standingRules.items.length, 1);
    assert.equal(initial.payload.standingRules.items[0].title, DEFAULT_TITLE);

    const noToken = makeRes();
    await server.handle(makeReq({ method: "POST", url: `${ROUTE}/api/standing-rules`, body: { action: "save", items: [customRule()] } }), noToken);
    assert.equal(noToken.statusCode, 403, "写路由缺 token 拒绝");
    assert.equal(saveCalls, 0);

    // 连接层兜底可以读，但 body 自证为人类不得触达 engine。
    const fallbackServer = new PanelServer({
      ctx: { get: (name) => (name === "connection" ? { requestRejection: () => undefined } : null) },
      engine,
      config: { routePath: ROUTE },
      logger: () => {},
    });
    const forged = makeRes();
    await fallbackServer.handle(makeReq({
      method: "POST", url: `${ROUTE}/api/standing-rules`,
      body: { action: "save", items: [customRule()], by: "human", actor: { kind: "human", trust: "verified", origin: "panel" } },
    }), forged);
    assert.equal(forged.statusCode, 403);
    assert.equal(JSON.parse(forged.body).code, "standing_rules_write_requires_human");
    assert.equal(saveCalls, 0, "body 自证身份不得触达 engine");
    assert.equal((await send(server, { method: "GET", url: `${ROUTE}/api/state` })).payload.standingRules.source, "builtin");

    const saved = await send(server, { method: "POST", url: `${ROUTE}/api/standing-rules`, body: { action: "save", items: [customRule()] } });
    assert.equal(saved.status, 200);
    assert.equal(saved.payload.ok, true);
    assert.equal(saved.payload.standingRules.source, "custom");
    assert.equal(saved.payload.standingRules.items[0].title, CUSTOM_TITLE);
    assert.equal(saveCalls, 1);
    const stateAfter = await send(server, { method: "GET", url: `${ROUTE}/api/state` });
    assert.equal(stateAfter.payload.standingRules.source, "custom");
    assert.equal(stateAfter.payload.standingRules.items[0].text, CUSTOM_TEXT);
    assert.equal(existsSync(join(dir, STANDING_RULES_STORE_FILE)), true);

    const bad = await send(server, { method: "POST", url: `${ROUTE}/api/standing-rules`, body: { action: "save", items: [customRule({ text: "  " })] } });
    assert.equal(bad.status, 422);
    assert.equal(bad.payload.ok, false);
    assert.equal(bad.payload.code, "invalid_standing_rules");
    assert.ok(Array.isArray(bad.payload.errors) && bad.payload.errors.length > 0);
    assert.ok(!bad.payload.error.includes(dir), "错误不回传运行期路径");
    assert.equal((await send(server, { method: "GET", url: `${ROUTE}/api/state` })).payload.standingRules.items[0].title, CUSTOM_TITLE, "失败不破坏旧值");

    const unknown = await send(server, { method: "POST", url: `${ROUTE}/api/standing-rules`, body: { action: "nope" } });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.payload.code, "standing_rules_action_invalid");

    const reset = await send(server, { method: "POST", url: `${ROUTE}/api/standing-rules`, body: { action: "reset" } });
    assert.equal(reset.status, 200);
    assert.equal(reset.payload.standingRules.source, "builtin");
    assert.equal(resetCalls, 1);
    assert.equal((await send(server, { method: "GET", url: `${ROUTE}/api/state` })).payload.standingRules.items[0].title, DEFAULT_TITLE);

    // 只读实例：状态可读，写/恢复默认都 503。
    engine.readOnly = true;
    const readOnlySave = await send(server, { method: "POST", url: `${ROUTE}/api/standing-rules`, body: { action: "save", items: [customRule()] } });
    assert.equal(readOnlySave.status, 503);
    assert.equal(readOnlySave.payload.code, "state_read_only");
    const readOnlyReset = await send(server, { method: "POST", url: `${ROUTE}/api/standing-rules`, body: { action: "reset" } });
    assert.equal(readOnlyReset.status, 503);
    assert.equal(readOnlyReset.payload.code, "state_read_only");
    engine.readOnly = false;

    // 旧引擎没有覆盖层方法：状态投影为 null，两个写动作均显式 503，不假装保存成功。
    const oldEngine = Object.create(engine);
    oldEngine.saveStandingRules = undefined;
    oldEngine.resetStandingRules = undefined;
    oldEngine.standingRulesState = undefined;
    const oldServer = new PanelServer({
      ctx: { get: () => null },
      engine: oldEngine,
      config: { routePath: ROUTE },
      logger: () => {},
    });
    const oldState = await send(oldServer, { method: "GET", url: `${ROUTE}/api/state` });
    assert.equal(oldState.status, 200);
    assert.equal(oldState.payload.standingRules, null);
    for (const body of [{ action: "save", items: [customRule()] }, { action: "reset" }]) {
      const unavailable = await send(oldServer, { method: "POST", url: `${ROUTE}/api/standing-rules`, body });
      assert.equal(unavailable.status, 503);
      assert.equal(unavailable.payload.code, "standing_rules_unavailable");
    }
  } finally {
    cleanup();
  }
});
