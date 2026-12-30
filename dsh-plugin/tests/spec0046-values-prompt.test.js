/**
 * spec0046-values-prompt.test.js — Spec 0046 回归：价值观按角色注入、节点提示词去红线/长基线、
 * 统一结果契约、常驻红线纯函数与存储层、SKILL 现行入口与 values 手册 role=values。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  ROLE_VALUES_BUDGETS,
  VALUES_FOR_ROLE,
  VALUES_CORE_ITEMS,
  defaultValuesCards,
  valuesCoreBlock,
  valuesRoleBlock,
} from "../lib/values-core.js";
import { nodePrompt } from "../lib/planner.js";
import {
  STANDING_RULE_ID,
  STANDING_RULE_TEXT,
  STANDING_RULE_TITLE,
  standingRulesBlock,
  standingRulesPromptBlock,
  withStandingRules,
} from "../lib/standing-rules.js";
import {
  loadStandingRules,
  resetStandingRules,
  saveStandingRules,
} from "../lib/standing-rules-store.js";
import { defaultValueItems } from "../lib/values-store.js";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { ManualStore, MANUAL_ROLES, renderManual } from "../lib/manuals.js";
import {
  CAMPAIGN_RESULT_JSON_EXAMPLE,
  VERIFIER_RESULT_JSON_EXAMPLE,
} from "../lib/result-prompt-contract.js";
import { withTempDir } from "./fake-runner.mjs";

const SKILL = readFileSync(new URL("../skill/agent-cluster/SKILL.md", import.meta.url), "utf8");
const VALUES_MANUAL = readFileSync(new URL("../skill/manuals/values.md", import.meta.url), "utf8");
const MANUAL_DIR = fileURLToPath(new URL("../skill/manuals", import.meta.url));

function makeEngine(dir) {
  return new ClusterEngine({ get: () => null }, {
    store: new LedgerStore(dir),
    runner: {},
    config: {},
    logger: () => {},
  });
}

test("0046 价值观角色预算：所有受管角色默认短句 ≤ 预算，只含精选条目，不渲长卡/反例/通用动作", () => {
  const roles = Object.keys(VALUES_FOR_ROLE);
  assert.ok(roles.length >= 8);
  for (const role of roles) {
    const block = valuesRoleBlock(role);
    const ids = VALUES_FOR_ROLE[role];
    assert.match(block, /^【行为准则】/, `${role} 缺统一短句标题`);
    assert.ok(block.length <= ROLE_VALUES_BUDGETS[role], `${role} 块 ${block.length} 超预算 ${ROLE_VALUES_BUDGETS[role]}`);
    assert.equal(block.split("\n").length, ids.length + 1, `${role} 行数应为精选条目数+1`);
    for (const id of ids) {
      const card = VALUES_CORE_ITEMS.find((item) => item.id === id);
      assert.ok(card, `未知价值观条目：${id}`);
      assert.ok(block.includes(`- ${card.name}：${card.core}`), `${role} 缺 ${card.name} core 短句`);
      if (card.text !== card.core) {
        assert.equal(block.includes(card.text), false, `${role} 不应注入 ${card.name} 完整解释`);
      }
    }
    assert.doesNotMatch(block, /可观察行为|反例：|通用动作|原样传达|原样放进|手册全文/, `${role} 短句块不应含长卡/转达令`);
  }
});

test("0046 价值观角色分配：按现行矩阵选条，所有角色都含 facts+integrity", () => {
  assert.deepEqual([...VALUES_FOR_ROLE.projectOwner], ["facts", "first-principles", "ownership", "integrity", "frugality"]);
  assert.deepEqual([...VALUES_FOR_ROLE.leader], ["facts", "ownership", "integrity", "frugality", "retrospective"]);
  assert.deepEqual([...VALUES_FOR_ROLE.planner], ["facts", "first-principles", "ownership", "integrity"]);
  assert.deepEqual([...VALUES_FOR_ROLE.worker], ["facts", "integrity", "frugality"]);
  assert.deepEqual([...VALUES_FOR_ROLE.verifier], ["facts", "integrity"]);
  assert.deepEqual([...VALUES_FOR_ROLE.reduce], ["facts", "ownership", "integrity"]);
  assert.deepEqual([...VALUES_FOR_ROLE.supervisor], ["facts", "ownership", "integrity"]);
  assert.deepEqual([...VALUES_FOR_ROLE.auditor], ["facts", "integrity"]);
  for (const [role, ids] of Object.entries(VALUES_FOR_ROLE)) {
    assert.ok(ids.includes("facts") && ids.includes("integrity"), `${role} 必须含 facts + integrity`);
  }

  const owner = valuesRoleBlock("projectOwner");
  for (const name of ["实事求是", "第一性原理", "向前一步·当责授权", "诚信守界", "勤俭可持续"]) {
    assert.ok(owner.includes(name), `projectOwner 缺 ${name}`);
  }
  const leader = valuesRoleBlock("leader");
  assert.ok(leader.includes("实事求是") && leader.includes("向前一步·当责授权") && leader.includes("诚信守界") && leader.includes("勤俭可持续") && leader.includes("复盘进化"));
  const planner = valuesRoleBlock("planner");
  assert.ok(planner.includes("第一性原理") && planner.includes("实事求是") && planner.includes("向前一步·当责授权") && planner.includes("诚信守界"));
  const worker = valuesRoleBlock("worker");
  assert.ok(worker.includes("实事求是") && worker.includes("诚信守界") && worker.includes("勤俭可持续"));
  assert.ok(worker.includes("最小够用，用完即清；长跑定期查单位经济"), "worker 默认用 core 短句");
  assert.ok(!worker.includes("规则合并不追加") && !worker.includes("状态另存"), "worker 不再注入完整解释长文");
  assert.equal(ROLE_VALUES_BUDGETS.worker, 140, "预算硬上限不得上调容纳噪声");
  assert.equal(ROLE_VALUES_BUDGETS.projectOwner, 230);
  assert.equal(ROLE_VALUES_BUDGETS.leader, 200);
  assert.ok(!worker.includes("第一性原理") && !worker.includes("向前一步·当责授权"));
});

test("0046 自定义六卡：valuesRoleBlock 按 name/core 渲染且仍遵守预算；超长/缺失卡回退内置短句", () => {
  const custom = defaultValuesCards();
  const facts = custom.find((card) => card.id === "facts");
  facts.name = "实事求真";
  facts.core = "先证据，后结论";
  facts.behaviors = ["不应渲染的可观察行为"];
  facts.counter = "不应渲染的反例";
  const ownership = custom.find((card) => card.id === "ownership");
  ownership.core = "交付带回执，写清 owner";

  const owner = valuesRoleBlock("projectOwner", { cards: custom });
  assert.match(owner, /实事求真：先证据，后结论/);
  assert.match(owner, /向前一步·当责授权：交付带回执，写清 owner/);
  assert.ok(owner.length <= ROLE_VALUES_BUDGETS.projectOwner);
  assert.doesNotMatch(owner, /不应渲染|可观察行为|反例：|通用动作/);
  const leader = valuesRoleBlock("leader", { cards: custom });
  assert.match(leader, /实事求真：先证据，后结论/);
  assert.match(leader, /向前一步·当责授权：交付带回执/);
  assert.match(leader, /诚信守界/);
  assert.doesNotMatch(leader, /第一性原理/);

  const over = defaultValuesCards();
  over.find((card) => card.id === "facts").core = "先证据".repeat(120);
  assert.equal(valuesRoleBlock("worker", { cards: over }), valuesRoleBlock("worker"), "超预算自定义核心句回退内置默认块");
  const missing = defaultValuesCards();
  missing.find((card) => card.id === "integrity").core = "";
  assert.equal(valuesRoleBlock("projectOwner", { cards: missing }), valuesRoleBlock("projectOwner"), "缺失核心卡整块回退内置短句");
});

test("0046 nodePrompt 不拼红线/价值观长基线；保留 writeScope、doneWhen 上下文、统一 JSON 契约并忽略旧注入参数", () => {
  const campaign = {
    id: "c-0046",
    objective: "核对节点提示词精简结果",
    constraints: [{ source: "human", text: "软约束：别改公开 API" }],
    nodes: [],
  };
  const doneWhen = "每个结论都有可回读证据";
  const taskWithDone = `整理证据\n\n验收标准（doneWhen）：\n${doneWhen}`;
  const cases = [
    { id: "u1", kind: "unit", title: "执行", taskText: taskWithDone, writeScope: "docs/report.md" },
    { id: "u2", kind: "unit", title: "受管 lead", teamRole: "lead", teamSize: 2, taskText: "分派成员" },
    { id: "v1", kind: "verify", title: "独立验收", verifies: ["u1"], taskText: taskWithDone },
    { id: "a1", kind: "audit", title: "审计", taskText: "核对证据" },
    { id: "i1", kind: "integrate", title: "集成" },
    { id: "c1", kind: "cell", title: "小组", verifies: ["u1"] },
  ];
  const defaultBlock = standingRulesBlock();
  const coreBlock = valuesCoreBlock();
  for (const node of cases) {
    const prompt = nodePrompt({ campaign, node, deps: [] });
    assert.equal(prompt.includes(defaultBlock), false, `${node.title} 不应含红线块`);
    assert.equal(prompt.includes(STANDING_RULE_TITLE), false, `${node.title} 不应含红线标题`);
    assert.equal(prompt.includes(STANDING_RULE_TEXT), false, `${node.title} 不应含红线原文`);
    assert.equal(prompt.includes(coreBlock), false, `${node.title} 不应含 valuesCoreBlock 长基线`);
    assert.equal(prompt.includes("【行为准则】"), false, `${node.title} 不应把价值观写进节点正文`);
    assert.ok(prompt.includes(`campaign 目标：${campaign.objective}`));
    assert.ok(prompt.includes(`阶段任务：${node.title}`));
    assert.match(prompt, /```json/);
    assert.ok(prompt.indexOf("软约束：别改公开 API") > prompt.indexOf(`阶段任务：${node.title}`), "软约束列在任务之后");
    if (node.taskText) assert.ok(prompt.includes(node.taskText), `${node.title} 缺任务正文`);
    if (node.taskText?.includes("验收标准（doneWhen）")) {
      assert.ok(prompt.includes("验收标准（doneWhen）"), `${node.title} 缺 doneWhen 上下文`);
      assert.ok(prompt.includes(doneWhen));
    }
    if (node.writeScope) assert.match(prompt, /写入范围（只许改这里）：docs\/report\.md/);
    const ignored = nodePrompt({
      campaign,
      node,
      deps: [],
      manualText: "不应出现的手册全文",
      values: defaultValuesCards(),
      standingRules: [{ id: STANDING_RULE_ID, title: "自定义红线", text: "自定义红线原文不应出现" }],
    });
    assert.equal(ignored, prompt, `${node.title} 旧注入参数应保留签名兼容但不改变正文`);
    assert.ok(!ignored.includes("不应出现的手册全文"));
    assert.ok(!ignored.includes("自定义红线原文不应出现"));
  }
  const lead = nodePrompt({ campaign, node: cases[1], deps: [] });
  assert.match(lead, /成员 prompt 只写子任务与输入指针/);
  assert.doesNotMatch(lead, /原样放进每个成员的 prompt|原样传达给每个子代理|共同行为准则 · 全员基线/);
});

test("0046 nodePrompt 统一结果契约：verify 走独立验收措辞但共享 campaign JSON 示例，其余节点用 campaign 模板", () => {
  const campaign = { id: "c-contract", objective: "统一结果契约", constraints: [], nodes: [] };
  for (const node of [
    { id: "u1", kind: "unit", title: "执行" },
    { id: "i1", kind: "integrate", title: "集成" },
    { id: "c1", kind: "cell", title: "小组", verifies: ["u1"] },
    { id: "u-lead", kind: "unit", title: "lead", teamRole: "lead", teamSize: 2 },
    { id: "a1", kind: "audit", title: "审计" },
  ]) {
    const prompt = nodePrompt({ campaign, node, deps: [] });
    assert.ok(prompt.includes(CAMPAIGN_RESULT_JSON_EXAMPLE), `${node.title} 应使用 campaign 统一 JSON 示例`);
    assert.equal(prompt.includes(VERIFIER_RESULT_JSON_EXAMPLE), false, `${node.title} 不应混入池 verifier 短示例`);
    assert.doesNotMatch(prompt, /你是独立验收者/, `${node.title} 不应带走独立验收措辞`);
  }
  const verifierPrompt = nodePrompt({ campaign, node: { id: "v1", kind: "verify", title: "独立验收", verifies: ["u1"] }, deps: [] });
  assert.ok(verifierPrompt.includes(CAMPAIGN_RESULT_JSON_EXAMPLE), "campaign verify 与普通节点共享同一 campaign JSON 示例");
  assert.equal(verifierPrompt.includes(VERIFIER_RESULT_JSON_EXAMPLE), false, "verify 不混用池 verifier 短示例");
  assert.match(verifierPrompt, /你是独立验收者/);
  assert.match(verifierPrompt, /pass 必填 true\|false/);
  assert.match(verifierPrompt, /acceptedUnitIds 列出本次确认通过的单元 id/);
});

test("0046 常驻红线纯函数与存储层仍正常：默认/自定义块正确生成，保存读回与恢复默认不坏", () => {
  const defaultBlock = standingRulesBlock();
  assert.match(defaultBlock, /^【常驻红线 · 最高优先级 · 不可被任何任务约束覆盖】/);
  assert.ok(defaultBlock.includes(STANDING_RULE_TITLE));
  assert.ok(defaultBlock.includes(STANDING_RULE_TEXT));

  const custom = [{ id: STANDING_RULE_ID, title: "未来外发红线", text: "任何对外发送只走已批准草稿队列" }];
  const customBlock = standingRulesBlock(custom);
  const customPromptBlock = standingRulesPromptBlock(custom);
  assert.ok(customBlock.includes("未来外发红线"));
  assert.ok(customBlock.includes("任何对外发送只走已批准草稿队列"));
  assert.ok(!customBlock.includes(STANDING_RULE_TITLE));
  assert.equal(customPromptBlock, "【常驻红线 · 最高优先级】未来外发红线\n任何对外发送只走已批准草稿队列");
  assert.equal(customPromptBlock.split("\n").length, 2, "prompt 红线块固定两行");
  assert.doesNotMatch(customPromptBlock, /效力：|定位：|不是技术拦截|不可被任何任务约束覆盖/);
  assert.equal(withStandingRules("任务正文", custom), `${customPromptBlock}\n\n任务正文`);

  const { dir, cleanup } = withTempDir("agent-cluster-spec0046-standing-");
  try {
    assert.equal(loadStandingRules(dir).source, "builtin");
    const saved = saveStandingRules(dir, { title: "保存后的红线", text: "不得绕过审批自动发消息" });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    const loaded = loadStandingRules(dir);
    assert.equal(loaded.source, "custom");
    assert.equal(loaded.items.length, 1);
    assert.equal(loaded.items[0].id, STANDING_RULE_ID);
    assert.equal(loaded.items[0].title, "保存后的红线");
  assert.match(standingRulesPromptBlock(loaded.items), /不得绕过审批自动发消息/);
    const reset = resetStandingRules(dir);
    assert.equal(reset.ok, true);
    assert.equal(loadStandingRules(dir).source, "builtin");
  } finally {
    cleanup();
  }
});

test("0046 engine.valuesItemsForPrompt：保存自定义后下一次角色块生效、重启读回、恢复默认回内置且旧块快照不被改写", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-spec0046-values-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    assert.equal(engine.valuesState().source, "builtin");
    assert.equal(engine.valuesItemsForPrompt(), undefined);
    const before = valuesRoleBlock("projectOwner", { cards: engine.valuesItemsForPrompt() });
    assert.match(before, /实事求是：有据才说，错了就改/);

    const custom = defaultValueItems();
    custom.find((card) => card.id === "facts").name = "实事求真";
    custom.find((card) => card.id === "facts").core = "先证据，后结论";
    custom.find((card) => card.id === "ownership").core = "交付带回执，写清 owner";
    const saved = engine.saveValues(custom, { actor: { id: "human:local" } });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.equal(engine.valuesState().source, "custom");
    assert.equal(engine.valuesItemsForPrompt().length, 6);
    const after = valuesRoleBlock("projectOwner", { cards: engine.valuesItemsForPrompt() });
    assert.match(after, /实事求真：先证据，后结论/);
    assert.match(after, /向前一步·当责授权：交付带回执，写清 owner/);
    assert.doesNotMatch(after, /可观察行为|反例：|通用动作/);
    assert.ok(before.includes("实事求真") === false, "保存前角色短句快照保持原样");

    const reopened = makeEngine(dir);
    await reopened.init();
    assert.equal(reopened.valuesState().source, "custom");
    assert.match(valuesRoleBlock("projectOwner", { cards: reopened.valuesItemsForPrompt() }), /实事求真：先证据，后结论/);

    const invalid = engine.saveValues(defaultValueItems().slice(0, 5));
    assert.equal(invalid.ok, false);
    assert.equal(engine.valuesState().source, "custom", "非法保存不破坏已有覆盖");
    assert.match(valuesRoleBlock("projectOwner", { cards: engine.valuesItemsForPrompt() }), /实事求真：先证据，后结论/);

    const reset = engine.resetValues({ actor: { id: "human:local" } });
    assert.equal(reset.ok, true);
    assert.equal(reset.values.source, "builtin");
    assert.equal(engine.valuesItemsForPrompt(), undefined);
    const resetBlock = valuesRoleBlock("projectOwner", { cards: engine.valuesItemsForPrompt() });
    assert.match(resetBlock, /实事求是：有据才说，错了就改/);
    assert.doesNotMatch(resetBlock, /实事求真/);
  } finally {
    cleanup();
  }
});

test("0046 SKILL 只写现行入口与协作边界：cluster_task 动作、Leader 专属动作、价值观按角色自动注入", () => {
  assert.match(SKILL, /^## 唯一入口：`cluster_task`$/m);
  assert.match(SKILL, /`action` 为 `plan`、`start`、`list`、`view`、`report`、`stop`（Leader 另有 `next`、`complete`）/);
  assert.match(SKILL, /负责人不直接 `next`\/`complete`/);
  assert.match(SKILL, /`cluster_team` 只有项目负责人可用/);
  assert.match(SKILL, /执行实体只有 `session` 和 `subagent`/);
  assert.match(SKILL, /原生 `subagent`（默认工作区可写、只带干活工具/);
  assert.match(SKILL, /跨区\/普通外部会话用 `session_send`（配 `session_list`）.*优先 `cluster_peer_send`/s);
  assert.match(SKILL, /价值观短句由插件按角色自动注入，派工不手抄价值观/);
  assert.doesNotMatch(SKILL, /prompt\.context|原样放进每个成员的 prompt|原样传达给每个子代理|旧工具不是默认入口/);
});

test("0046 values 手册：role=values 经 ManualStore 正常加载渲染，保留六卡/自检/经营审查，不被当作 lead 自动下发", () => {
  assert.ok(MANUAL_ROLES.includes("values"));
  const store = new ManualStore({ dirs: [{ path: MANUAL_DIR, origin: "builtin" }] }).init();
  assert.deepEqual(store.errors, []);
  const manual = store.get("values");
  assert.ok(manual, "内置 values 手册缺失");
  assert.equal(manual.role, "values");
  assert.equal(manual.version, "10");
  assert.equal(manual.origin, "builtin");
  assert.match(VALUES_MANUAL, /^<!-- manual: id=values role=values version=10 -->$/m);
  assert.ok(!store.list("lead").some((item) => item.id === "values"), "values 不得再作为 lead 手册自动下发");
  const text = renderManual(manual);
  assert.ok(text.startsWith("## 角色手册\n"));
  assert.ok(!text.includes("<!-- manual:"));
  for (const re of [/## 一页 6 条卡（会前自读）/, /## 自检 6 问/, /## 经营审查四问/, /prompt\.context/]) {
    assert.match(text, re, `values 手册缺现行内容：${re}`);
  }
  assert.ok(!text.includes("## 把培训变成节奏"), "旧培训长课已退出默认 values 手册");
});
