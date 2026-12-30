/**
 * hygiene-coverage.test.js — 0040/P1-C：技能卫生检查的覆盖补强回归。
 *
 * 覆盖真实工具 description（createClusterTools + createPeerTools + workspace 工具，顶层 + 嵌套参数）、standingRulesBlock()、
 * valuesCoreBlock(defaultValuesCards())、renderManual() 渲染结果，
 * 以及面板价值观页/常驻红线的可见字符串字面量与 panel↔client 同步。
 * 每个新面都做“旧噪声/禁用口径注入 → 必须报 finding”的负向验证；
 * 注释里的旧词不得被误报；合法「软约束」约束域文本不得被误杀。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  PANEL_VALUES_REQUIRED_COPIES,
  PANEL_VALUES_SCOPE_COPY,
  OWNER_TASK_SCHEMA_CHARS_LIMIT,
  PUBLIC_PEER_DESCRIPTION_CHARS_LIMIT,
  VALUES_CORE_CHARS_LIMIT,
  VALUES_CORE_CUSTOM_CHARS_LIMIT,
  checkSkillHygiene,
  collectToolDescriptionEntries,
  extractPanelVisibleCopy,
  loadRepoHygieneInput,
} from "../scripts/check_skill_hygiene.js";
import { parseManual, renderManual } from "../lib/manuals.js";
import { createPeerTools } from "../lib/peer-comm.js";
import { createPublicTools } from "../lib/public-surface.js";
import { standingRulesBlock } from "../lib/standing-rules.js";
import { createTeamReportTools } from "../lib/team-report.js";
import { createClusterTools } from "../lib/tools.js";
import { createWorkspaceToolDefinitions } from "../lib/workspace-tools.js";
import { defaultValuesCards, valuesCoreBlock } from "../lib/values-core.js";
import { narrowTaskParameters } from "../lib/role-tool-profile.js";

const PLUGIN_ROOT = fileURLToPath(new URL("../", import.meta.url));
const SCRIPT = fileURLToPath(new URL("../scripts/check_skill_hygiene.js", import.meta.url));
const repoInput = () => loadRepoHygieneInput(PLUGIN_ROOT);
const codes = (result) => result.findings.map((finding) => finding.code);
const hasCode = (result, code) => codes(result).includes(code);
const compact = (text) => String(text ?? "").replace(/\s+/g, "");

function actualRenderedManuals(manuals) {
  const rendered = {};
  for (const [id, raw] of Object.entries(manuals)) {
    const parsed = parseManual(raw, { id });
    assert.equal(parsed.ok, true, `${id}: ${JSON.stringify(parsed.errors)}`);
    rendered[id] = renderManual(parsed.manual);
  }
  return rendered;
}

test("0040: 公开五工具与内部定义 description 覆盖来自真实定义，体积入报告", () => {
  const input = repoInput();
  const result = checkSkillHygiene(input);
  assert.deepEqual(result.findings, [], JSON.stringify(result.findings));
  assert.equal(input.valuesCoreBlock, valuesCoreBlock());
  assert.equal(input.valuesCoreCustomBlock, valuesCoreBlock(defaultValuesCards()));
  assert.equal(input.standingRulesBlock, standingRulesBlock());
  assert.deepEqual(input.tools.map((tool) => tool.name), createClusterTools({ engine: {} }).map((tool) => tool.name));
  assert.deepEqual(
    input.workspaceTools.map((tool) => tool.name),
    createWorkspaceToolDefinitions().map((tool) => tool.name),
  );
  assert.deepEqual(
    input.peerTools.map((tool) => tool.name),
    createPeerTools({ engine: {}, stateDir: null }).map((tool) => tool.name),
  );
  assert.deepEqual(input.peerTools.map((tool) => tool.name), ["cluster_peers", "cluster_peer_send", "cluster_peer_inbox"]);
  assert.deepEqual(
    input.publicTools.map((tool) => tool.name),
    createPublicTools({ engine: {}, stateDir: null }).map((tool) => tool.name),
  );
  assert.deepEqual(
    input.teamReportTools.map((tool) => tool.name),
    createTeamReportTools({ engine: {}, stateDir: null }).map((tool) => tool.name),
  );
  assert.ok(input.teamAssignmentPrompt.includes("本次交办"), "常驻 Leader 交办 prompt 必须来自真实函数输出");
  assert.deepEqual(input.publicTools.map((tool) => tool.name), ["cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send"]);
  assert.deepEqual(
    input.leadAllowedTools, ["subagent", "send_message", "list_agents", "cluster_task", "cluster_peers", "cluster_peer_send"],
  );
  assert.ok(input.nodeDeniedTools.includes("cluster_task") && input.nodeDeniedTools.includes("cluster_team"));

  const entries = [
    ...collectToolDescriptionEntries(input.tools, "lib/tools.js"),
    ...collectToolDescriptionEntries(input.workspaceTools, "lib/workspace-tools.js"),
    ...collectToolDescriptionEntries(input.peerTools, "lib/peer-comm.js"),
  ];
  const publicEntries = collectToolDescriptionEntries(input.publicTools, "lib/public-surface.js");
  const peerEntries = collectToolDescriptionEntries(input.peerTools, "lib/peer-comm.js");
  const parameterEntries = entries.filter((entry) => entry.kind === "parameter");
  assert.equal(peerEntries.length, 15, "3 个 peer 工具 = 3 个顶层 + 12 个参数 description（含 wake）");
  assert.equal(peerEntries.filter((entry) => entry.kind === "parameter").length, 12);
  assert.ok(peerEntries.some((entry) => entry.file === "lib/peer-comm.js#cluster_peer_send.parameters.properties.toLeadId.description"));
  const publicParamCount = publicEntries.filter((entry) => entry.kind === "parameter").length;
  assert.equal(publicParamCount, 100, "5 个真实公开工具的嵌套参数 description 计数（含 boundary.permission、include_team_assignments、schedule timing、northStars/northStar/funnel 与负责人撤销/换绑参数）");
  assert.equal(publicEntries.length, publicParamCount + 5, "公开 description 总数 = 5 个顶层 + 全部嵌套参数 description");
  assert.equal(publicEntries.filter((entry) => entry.kind === "parameter").length, publicParamCount);
  assert.ok(publicEntries.some((entry) => entry.file === "lib/public-surface.js#cluster_team.parameters.properties.maxWorkers.description"));
  assert.ok(publicEntries.some((entry) => entry.file === "lib/public-surface.js#cluster_peers.parameters.properties.sinceSeq.description"));
  assert.ok(publicEntries.some((entry) => entry.file === "lib/public-surface.js#cluster_peer_send.description"));
  assert.ok(entries.length >= 60, "应覆盖内部当前定义与嵌套参数 description");
  assert.ok(parameterEntries.length > 50, "嵌套参数 description 必须真被收集");
  assert.ok(entries.some((entry) => entry.file.includes(".parameters.") && entry.kind === "parameter"));
  assert.equal(result.sizes.toolCount, input.tools.length + input.workspaceTools.length + input.peerTools.length);
  assert.ok(result.sizes.toolCount >= 7, "内部调用仍须扫到 cluster_task、workspace 3 件与 peer 3 件");
  assert.ok(result.sizes.toolParamDescriptions >= 56, "当前内部定义参数 description 覆盖不得缩水（公开 actionKey/leaseMs 移除后为 56）");
  assert.equal(result.sizes.toolParamDescriptions, parameterEntries.length);
  assert.equal(result.sizes.toolDescriptionChars, entries.reduce((sum, entry) => sum + entry.text.length, 0));
  assert.equal(result.coverage.tools.count, result.sizes.toolCount);
  assert.equal(result.coverage.tools.publicTools, 5);
  assert.equal(result.coverage.tools.publicToolDescriptions, publicEntries.length);
  assert.equal(result.coverage.tools.peerTools, 3);
  assert.equal(result.coverage.tools.parameterDescriptions, result.sizes.toolParamDescriptions);
  assert.equal(result.coverage.tools.descriptionChars, result.sizes.toolDescriptionChars);
  assert.ok(!hasCode(result, "TERM_SOFT_CONSTRAINT_DISCIPLINE"));
  assert.ok(result.coverage.tools.publicPeerDescriptionChars.cluster_peer_send <= PUBLIC_PEER_DESCRIPTION_CHARS_LIMIT);
  assert.ok(result.coverage.tools.publicPeerDescriptionChars.cluster_peers <= PUBLIC_PEER_DESCRIPTION_CHARS_LIMIT);
  assert.ok(result.coverage.tools.ownerTaskSchemaChars <= OWNER_TASK_SCHEMA_CHARS_LIMIT);

  // 0045：公开工具面、非默认参考、角色权限面（含 cell-leader→reduce）都要有负向回归。
  let bad = repoInput();
  bad.publicTools = bad.publicTools.map((tool) => (
    tool.name === "cluster_task" ? { ...tool, description: `${tool.description}\n旧 campaign 编排` } : tool
  ));
  let got = checkSkillHygiene(bad);
  assert.ok(got.findings.some((finding) => finding.code === "SKILL_CARRIER_VOCABULARY" && finding.file === "lib/public-surface.js#cluster_task.description"));

  bad = repoInput();
  bad.teamReportTools = bad.teamReportTools.map((tool) => (
    tool.name === "cluster_team_report"
      ? { ...tool, description: `${tool.description}\n报告写入 team-reports.jsonl 并由 engine.steerSession 投递` }
      : tool
  ));
  got = checkSkillHygiene(bad);
  assert.ok(got.findings.some((finding) => finding.code === "PROMPT_NOISE_INTERNAL_IMPL"
    && finding.file.startsWith("lib/team-report.js#cluster_team_report")),
  "团队汇报工具 description 泄露内部存储/路由必须被抓");

  bad = repoInput();
  bad.teamAssignmentPrompt = `${bad.teamAssignmentPrompt}\n2026-12-22 交办（见 lib/engine.js），尚未热加载 v9`;
  got = checkSkillHygiene(bad);
  for (const code of ["PROMPT_NOISE_DATE", "PROMPT_NOISE_INTERNAL_PATH", "PROMPT_NOISE_RELEASE_STATUS", "PROMPT_NOISE_VERSION"]) {
    assert.ok(hasCode(got, code), `常驻 Leader 交办 prompt 应抓 ${code}；实际 ${codes(got).join(",")}`);
  }

  bad = repoInput();
  bad.reference += "\n旧 campaign 编排";
  got = checkSkillHygiene(bad);
  assert.ok(got.findings.some((finding) => finding.code === "SKILL_CARRIER_VOCABULARY" && finding.file === "skill/agent-cluster/reference/full-manual.md"));

  bad = repoInput();
  bad.leadAllowedTools = [];
  assert.ok(hasCode(checkSkillHygiene(bad), "COVERAGE_ROLE_SURFACES_MISSING"));
  bad = repoInput();
  bad.leadAllowedTools = [...bad.leadAllowedTools, "cluster_team"];
  assert.ok(hasCode(checkSkillHygiene(bad), "ROLE_LEAD_TEAM_FORBIDDEN"));
  bad = repoInput();
  bad.nodeDeniedTools = bad.nodeDeniedTools.filter((name) => name !== "workflow");
  assert.ok(hasCode(checkSkillHygiene(bad), "ROLE_WORKER_SURFACE_DRIFT"));

  bad = repoInput();
  bad.manuals.verifier = bad.manuals.verifier
    .replace("最终回复必须且只能包含一个 `json` 代码块", "最终回复可以包含多个 json 代码块")
    + "\n尚未向 verifier 开放 view/report";
  got = checkSkillHygiene(bad);
  assert.ok(hasCode(got, "SEMANTIC_ROLE_SURFACE_HONESTY"), `verifier 手册缺实际结论契约应被抓：${codes(got).join(",")}`);
  assert.ok(hasCode(got, "SEMANTIC_ROLE_STALE_UNAVAILABLE"), `verifier 手册旧未开通话术应被抓：${codes(got).join(",")}`);

  bad = repoInput();
  bad.manuals["cell-leader"] = bad.manuals["cell-leader"].replace(
    "reduce 可用 `cluster_task` 的 `list`、`view`、`report`",
    "当前不产生该角色，reduce 不能直接调用 `cluster_task`",
  );
  got = checkSkillHygiene(bad);
  assert.ok(hasCode(got, "SEMANTIC_ROLE_SURFACE_HONESTY"), `cell-leader 手册缺 reduce 实际可见面应被抓：${codes(got).join(",")}`);
  assert.ok(hasCode(got, "SEMANTIC_ROLE_STALE_UNAVAILABLE"), `cell-leader 手册旧不产角色话术应被抓：${codes(got).join(",")}`);
});

test("0040: 工具顶层/嵌套参数 description 的软纪律与旧噪声残留会被抓", () => {
  let bad = repoInput();
  bad.tools = bad.tools.map((tool) => (tool.name === "cluster_task" ? { ...tool, description: `${tool.description}\n软纪律` } : tool));
  let result = checkSkillHygiene(bad);
  assert.ok(hasCode(result, "TERM_SOFT_DISCIPLINE"));
  assert.ok(
    result.findings.some((finding) => finding.code === "TERM_SOFT_DISCIPLINE" && finding.file === "lib/tools.js#cluster_task.description"),
    `工具顶层 description 的 finding 应定位到定义路径：${JSON.stringify(result.findings.slice(0, 3))}`,
  );

  bad = repoInput();
  const task = bad.tools.find((tool) => tool.name === "cluster_task");
  const action = task.parameters.properties.action;
  assert.equal(typeof action.description, "string");
  action.description += " W90 2026-12-21 v19 尚未热加载";
  result = checkSkillHygiene(bad);
  for (const code of [
    "PROMPT_NOISE_WORKSHOP",
    "PROMPT_NOISE_DATE",
    "PROMPT_NOISE_VERSION",
    "PROMPT_NOISE_RELEASE_STATUS",
  ]) {
    assert.ok(hasCode(result, code), `嵌套参数 description 应抓 ${code}；实际 ${codes(result).join(",")}`);
  }
  assert.ok(
    result.findings.some(
      (finding) => finding.code === "PROMPT_NOISE_VERSION" && finding.file === "lib/tools.js#cluster_task.parameters.properties.action.description",
    ),
    "嵌套参数 finding 应定位到具体参数路径",
  );

  // 非软纪律的「软约束」追加不产生 finding（不能把约束域术语一刀切）。
  const legal = repoInput();
  legal.tools.find((tool) => tool.name === "cluster_task").description += " 软约束是边界说明用语。";
  assert.deepEqual(checkSkillHygiene(legal).findings, []);
});

test("0040: createPeerTools 三个真实工具及其参数 description 的软纪律/可见 vN 会被抓", () => {
  for (const name of ["cluster_peers", "cluster_peer_send", "cluster_peer_inbox"]) {
    const bad = repoInput();
    const tool = bad.peerTools.find((item) => item.name === name);
    assert.ok(tool, `loader 必须载入 createPeerTools 的 ${name}`);
    tool.description += "\n软纪律 v42";
    const result = checkSkillHygiene(bad);
    assert.ok(hasCode(result, "TERM_SOFT_DISCIPLINE"), `${name}.description 软纪律应被抓；实际 ${codes(result).join(",")}`);
    assert.ok(hasCode(result, "PROMPT_NOISE_VERSION"), `${name}.description 可见 v42 应被抓`);
    assert.ok(
      result.findings.some((finding) => finding.code === "TERM_SOFT_DISCIPLINE" && finding.file === `lib/peer-comm.js#${name}.description`),
      `${name} finding 应定位到 lib/peer-comm.js 对应工具`,
    );
  }

  const bad = repoInput();
  const textParam = bad.peerTools.find((tool) => tool.name === "cluster_peer_send").parameters.properties.text;
  assert.equal(typeof textParam.description, "string");
  textParam.description += " 软纪律 v42";
  const result = checkSkillHygiene(bad);
  assert.ok(hasCode(result, "TERM_SOFT_DISCIPLINE"), `peer 参数 description 软纪律应被抓；实际 ${codes(result).join(",")}`);
  assert.ok(hasCode(result, "PROMPT_NOISE_VERSION"), "peer 参数 description 可见 v42 应被抓");
  assert.ok(
    result.findings.some(
      (finding) =>
        finding.code === "TERM_SOFT_DISCIPLINE" &&
        finding.file === "lib/peer-comm.js#cluster_peer_send.parameters.properties.text.description",
    ),
    "peer 参数 finding 应定位到具体参数 description 路径",
  );
});

test("0040: standingRulesBlock() 真实输出扫 id/version/禁用词；合法软约束不误伤", () => {
  const input = repoInput();
  assert.equal(input.standingRulesBlock, standingRulesBlock());
  let result = checkSkillHygiene(input);
  assert.deepEqual(result.findings, [], JSON.stringify(result.findings));
  assert.equal(result.coverage.standingRulesChars, input.standingRulesBlock.length);
  assert.equal(result.sizes.standingRulesChars, input.standingRulesBlock.length);
  assert.ok(!/(?:^|[^A-Za-z0-9_])id\s*=/.test(input.standingRulesBlock), "当前 standingRulesBlock 不应含 id= 元数据");
  assert.ok(!/(?<![A-Za-z0-9_])v\d+(?![A-Za-z0-9_])/.test(input.standingRulesBlock), "当前 standingRulesBlock 不应含可见 vN");

  let bad = repoInput();
  bad.standingRulesBlock += "\n（id=lead-rule · v2）\n软纪律";
  result = checkSkillHygiene(bad);
  assert.ok(hasCode(result, "PROMPT_NOISE_INTERNAL_ID"), `应抓 standingRulesBlock id=；实际 ${codes(result).join(",")}`);
  assert.ok(hasCode(result, "PROMPT_NOISE_VERSION"));
  assert.ok(hasCode(result, "TERM_SOFT_DISCIPLINE"));
  assert.ok(result.findings.some((finding) => finding.code === "PROMPT_NOISE_INTERNAL_ID" && finding.file === "lib/standing-rules.js"));

  const legal = repoInput();
  legal.standingRulesBlock += "\n请在 boundary 说明中写明软约束（例如 writeScope）；不得用旧编排词汇。";
  assert.deepEqual(checkSkillHygiene(legal).findings, []);
});

test("0040: valuesCoreBlock 默认 ≤900 不升，自定义六卡完整渲染另设 ≤4000 上限", () => {
  assert.equal(VALUES_CORE_CHARS_LIMIT, 900);
  assert.equal(VALUES_CORE_CUSTOM_CHARS_LIMIT, 4000);
  const input = repoInput();
  assert.equal(input.valuesCoreBlock, valuesCoreBlock());
  assert.equal(input.valuesCoreCustomBlock, valuesCoreBlock(defaultValuesCards()));
  assert.ok(input.valuesCoreCustomBlock.length > input.valuesCoreBlock.length, "完整默认六卡渲染应不同于默认常驻 900 版");
  const result = checkSkillHygiene(input);
  assert.deepEqual(result.findings, [], JSON.stringify(result.findings));
  assert.equal(result.sizes.valuesCoreCustomChars, input.valuesCoreCustomBlock.length);
  assert.ok(result.sizes.valuesCoreCustomChars <= VALUES_CORE_CUSTOM_CHARS_LIMIT);
  assert.ok(result.sizes.valuesCoreChars <= VALUES_CORE_CHARS_LIMIT);
  assert.equal(result.coverage.valuesCoreCustomChars, result.sizes.valuesCoreCustomChars);

  let bad = repoInput();
  bad.valuesCoreCustomBlock += "\n软纪律 v19 W90 2026-12-21 尚未热加载";
  let badResult = checkSkillHygiene(bad);
  for (const code of [
    "TERM_SOFT_DISCIPLINE",
    "PROMPT_NOISE_VERSION",
    "PROMPT_NOISE_WORKSHOP",
    "PROMPT_NOISE_DATE",
    "PROMPT_NOISE_RELEASE_STATUS",
  ]) {
    assert.ok(hasCode(badResult, code), `自定义 values 块应抓 ${code}；实际 ${codes(badResult).join(",")}`);
  }

  bad = repoInput();
  bad.valuesCoreCustomBlock += "甲".repeat(VALUES_CORE_CUSTOM_CHARS_LIMIT);
  badResult = checkSkillHygiene(bad);
  assert.ok(hasCode(badResult, "BUDGET_VALUES_CORE_CUSTOM"), `自定义完整渲染超 4000 应报专门预算码；实际 ${codes(badResult).join(",")}`);
  assert.ok(!hasCode(badResult, "BUDGET_VALUES_CORE"), "自定义上限不能顶替默认 900 预算码");

  bad = repoInput();
  bad.valuesCoreBlock += "甲".repeat(VALUES_CORE_CHARS_LIMIT);
  badResult = checkSkillHygiene(bad);
  assert.ok(hasCode(badResult, "BUDGET_VALUES_CORE"), "默认 valuesCoreBlock 仍受 900 上限约束");
});

test("0040: renderManual() 渲染结果（含渲染头）逐本扫描；回显 manual id 会报错", () => {
  const input = repoInput();
  const actual = actualRenderedManuals(input.manuals);
  for (const [id, rendered] of Object.entries(actual)) {
    assert.ok(rendered.startsWith("## 角色手册\n"), `${id} 渲染头应为人类可读标题`);
    assert.ok(!rendered.split("\n")[0].includes(id), `${id} 渲染头不得回显内部 manual id`);
  }

  // 显式传入实际 renderManual 输出：raw 头的内部 id/version 元数据不能被当成可见噪声。
  const withRendered = repoInput();
  withRendered.renderedManuals = actual;
  const result = checkSkillHygiene(withRendered);
  assert.deepEqual(result.findings, [], JSON.stringify(result.findings));
  assert.equal(result.coverage.renderedManuals, Object.keys(actual).length);

  let bad = repoInput();
  bad.renderedManuals = {
    ...actual,
    lead: actual.lead.replace("## 角色手册\n", "## 角色手册（lead）\n"),
  };
  let badResult = checkSkillHygiene(bad);
  assert.ok(hasCode(badResult, "MANUAL_RENDER_HEADER_INTERNAL_ID"), `旧渲染头应被抓；实际 ${codes(badResult).join(",")}`);

  bad = repoInput();
  bad.renderedManuals = {
    ...actual,
    values: `${actual.values.replace("## 角色手册\n", "## 角色手册 v7\n")}\n软纪律 W90 2026-12-21 尚未热加载`,
  };
  badResult = checkSkillHygiene(bad);
  for (const code of [
    "PROMPT_NOISE_VERSION",
    "TERM_SOFT_DISCIPLINE",
    "PROMPT_NOISE_WORKSHOP",
    "PROMPT_NOISE_DATE",
    "PROMPT_NOISE_RELEASE_STATUS",
  ]) {
    assert.ok(hasCode(badResult, code), `渲染手册应抓 ${code}；实际 ${codes(badResult).join(",")}`);
  }

  bad = repoInput();
  bad.renderedManuals = { ...actual, executor: `${actual.executor}\nid=executor-rule` };
  assert.ok(hasCode(checkSkillHygiene(bad), "PROMPT_NOISE_INTERNAL_ID"), "渲染正文的 id= 元数据应被抓");
});

test("0040: 价值观面板可见文案锚点与 panel↔client 同步；注释里的旧词不误报", () => {
  const input = repoInput();
  const panelCopy = extractPanelVisibleCopy(input.panel);
  const clientCopy = extractPanelVisibleCopy(input.client);
  assert.deepEqual(panelCopy.missing, []);
  assert.deepEqual(clientCopy.missing, []);
  assert.ok(panelCopy.entries.length > 100);
  assert.equal(panelCopy.entries.length, clientCopy.entries.length);

  for (const surface of [
    { name: "web/panel.js", copy: panelCopy },
    { name: "lib/client.js", copy: clientCopy },
  ]) {
    const visible = surface.copy.entries.map((entry) => compact(entry.text));
    for (const anchor of PANEL_VALUES_REQUIRED_COPIES) {
      assert.ok(visible.some((text) => text.includes(compact(anchor))), `${surface.name} 缺少可见文案：${anchor}`);
    }
    assert.ok(!surface.copy.entries.some((entry) => /子代理提示词/.test(entry.text)), `${surface.name} 不应有旧口径`);
  }

  const result = checkSkillHygiene(input);
  assert.deepEqual(result.findings, [], JSON.stringify(result.findings));
  assert.equal(result.coverage.panelVisibleStrings, panelCopy.entries.length);
  assert.equal(result.coverage.clientVisibleStrings, clientCopy.entries.length);

  // 篡改 panel 的可见保存范围：旧口径 + 软纪律 + 各类旧噪声都必须报，且与 client 漂移。
  let bad = repoInput();
  assert.ok(bad.panel.includes(PANEL_VALUES_SCOPE_COPY));
  const spoilt = "保存后只影响之后生成的节点/子代理提示词；软纪律 v19 W90 2026-12-21 尚未热加载；历史证据与账本不改写。";
  bad.panel = bad.panel.split(PANEL_VALUES_SCOPE_COPY).join(spoilt);
  let badResult = checkSkillHygiene(bad);
  for (const code of [
    "PANEL_VALUES_WRONG_SCOPE",
    "PANEL_VALUES_SCOPE_MISSING",
    "TERM_SOFT_DISCIPLINE",
    "PROMPT_NOISE_VERSION",
    "PROMPT_NOISE_WORKSHOP",
    "PROMPT_NOISE_DATE",
    "PROMPT_NOISE_RELEASE_STATUS",
    "PANEL_VALUES_CLIENT_DRIFT",
  ]) {
    assert.ok(hasCode(badResult, code), `篡改价值观可见文案应抓 ${code}；实际 ${codes(badResult).join(",")}`);
  }
  assert.ok(
    badResult.findings.some((finding) => finding.code === "PANEL_VALUES_WRONG_SCOPE" && finding.file === "web/panel.js"),
    "旧「子代理提示词」口径应定位到面板源码",
  );

  // toolbar 可见文案的可见版本号也要抓。
  bad = repoInput();
  bad.panel = bad.panel.replace("编辑价值观", "编辑价值观 v19");
  assert.ok(hasCode(checkSkillHygiene(bad), "PROMPT_NOISE_VERSION"), "toolbar 文案的 v19 应被可见字面量扫描抓到");

  // 仅 client 漂移（安全文案）也必须报，防止只改 panel 没重建 client。
  bad = repoInput();
  const label = "口径来源：内置 values 手册（values-core）· 六卡展示；注入按角色精选 core 短句";
  assert.ok(bad.client.includes(label));
  bad.client = bad.client.replace(label, `${label}（旧口径）`);
  assert.ok(hasCode(checkSkillHygiene(bad), "PANEL_VALUES_CLIENT_DRIFT"), "panel/client 可见文案不同步应报");

  // 在 values 区域插入含旧词的 JS 注释：不是可见字符串，不得报 finding。
  bad = repoInput();
  const marker = "function renderValuesPage() {";
  const at = bad.panel.indexOf(marker);
  assert.ok(at >= 0);
  bad.panel = `${bad.panel.slice(0, at + marker.length)}\n    // 软纪律 W90 v19 2026-12-21 尚未热加载 子代理提示词\n    /* 软纪律 注释同样不算可见文案 */${bad.panel.slice(at + marker.length)}`;
  assert.deepEqual(checkSkillHygiene(bad).findings, [], "JS 注释里的旧词不能被当成可见文案");
});

test("0040: 常驻红线编辑区若在可见拼接中回显 STANDING_RULE.id/.version 会被抓", () => {
  let bad = repoInput();
  const needle = 'h("div", "ac-standing-editor-kicker", "常驻红线 · 最高优先级")';
  assert.ok(bad.panel.includes(needle));
  bad.panel = bad.panel.replace(needle, `h("div", "ac-standing-editor-kicker", "常驻红线 · 最高优先级（id=" + STANDING_RULE.id + " · v" + STANDING_RULE.version + "）")`);
  const result = checkSkillHygiene(bad);
  assert.ok(hasCode(result, "PANEL_STANDING_RULE_METADATA"), `横幅回显 id/version 应报；实际 ${codes(result).join(",")}`);
  assert.ok(hasCode(result, "PROMPT_NOISE_INTERNAL_ID"), "可见 id= 字面量也必须被抓");
});

test("0040: 缺失新覆盖输入/源码区域必须阻断，不得静默退化成零覆盖", () => {
  const bad = repoInput();
  bad.tools = [];
  bad.publicTools = [];
  bad.reference = "";
  bad.workspaceTools = [];
  bad.peerTools = [];
  bad.standingRulesBlock = "";
  bad.valuesCoreCustomBlock = "";
  bad.teamReportTools = [];
  bad.teamAssignmentPrompt = "";
  bad.runtimeSources = {};
  const result = checkSkillHygiene(bad);
  for (const code of [
    "COVERAGE_TOOLS_MISSING",
    "COVERAGE_PUBLIC_TOOLS_MISSING",
    "COVERAGE_REFERENCE_MISSING",
    "COVERAGE_PEER_TOOLS_MISSING",
    "COVERAGE_STANDING_RULES_MISSING",
    "COVERAGE_VALUES_CUSTOM_MISSING",
    "COVERAGE_TEAM_REPORT_TOOLS_MISSING",
    "COVERAGE_TEAM_ASSIGNMENT_PROMPT_MISSING",
    "COVERAGE_RUNTIME_SOURCES_MISSING",
  ]) {
    assert.ok(hasCode(result, code), `缺失覆盖输入应报 ${code}；实际 ${codes(result).join(",")}`);
  }

  const noRegion = repoInput();
  noRegion.panel = noRegion.panel.split("var VALUES_PANEL = [").join("var VALUES_PANEL_RENAMED = [");
  assert.ok(hasCode(checkSkillHygiene(noRegion), "COVERAGE_PANEL_REGION_MISSING"), "找不到 values 区域必须报覆盖失败");
});

test("NR-P2-3/4: 运行时 nextAction/错误文案源纳入卫生扫描，等待式与内部预算名残留被抓，注释不误伤", () => {
  const input = repoInput();
  const current = checkSkillHygiene(input);
  assert.equal(current.coverage.runtimeSources, 4, "tools/task-entry/work-projection/work-queue 四个运行时文案源都应载入");
  assert.deepEqual(current.findings, []);

  let bad = repoInput();
  bad.runtimeSources["lib/task-entry.js"] += '\nconst stale = "批量或值守待引擎接通后再用。";\n';
  assert.ok(hasCode(checkSkillHygiene(bad), "RUNTIME_NO_WAITING_PROMISE"));
  bad = repoInput();
  bad.runtimeSources["lib/tools.js"] += '\nconst stale = "active 墙钟 1s/2s（maxWallMs 硬上限）";\n';
  assert.ok(hasCode(checkSkillHygiene(bad), "RUNTIME_INTERNAL_BUDGET_NAME"));

  const commentsOnly = repoInput();
  commentsOnly.runtimeSources["lib/tools.js"] += "\n// 历史注释：待引擎接通后再用；maxWallMs 硬墙\n/* 待引擎接通 */\n";
  assert.deepEqual(checkSkillHygiene(commentsOnly).findings, [], "注释不是运行时可见文案，不得误伤");
});

test("0047: 公开 peer description ≤300 字符与负责人窄 cluster_task schema ≤6500 字符/参数面防回弹", () => {
  const input = repoInput();
  const result = checkSkillHygiene(input);
  assert.deepEqual(result.findings, [], JSON.stringify(result.findings));
  const base = input.tools.find((tool) => tool.name === "cluster_task");
  assert.ok(base?.parameters, "真实 cluster_task 基础 parameters 必须存在");
  const narrowed = narrowTaskParameters(
    base.parameters,
    ["plan", "start", "list", "view", "report", "stop", "resume"],
    "projectOwner",
  );
  assert.equal(result.coverage.tools.ownerTaskSchemaChars, JSON.stringify(narrowed).length);
  assert.ok(result.coverage.tools.ownerTaskSchemaChars <= OWNER_TASK_SCHEMA_CHARS_LIMIT);
  assert.doesNotMatch(String(narrowed.properties.action.description || ""), /next=|complete=/);
  for (const key of ["claimId", "result", "summary", "changedFiles"]) {
    assert.equal(Object.hasOwn(narrowed.properties, key), false, `负责人窄 cluster_task 不应暴露 ${key}`);
  }
  assert.ok(result.coverage.tools.publicPeerDescriptionChars.cluster_peer_send <= PUBLIC_PEER_DESCRIPTION_CHARS_LIMIT);
  assert.ok(result.coverage.tools.publicPeerDescriptionChars.cluster_peers <= PUBLIC_PEER_DESCRIPTION_CHARS_LIMIT);

  const tooLongPeer = repoInput();
  tooLongPeer.publicTools = tooLongPeer.publicTools.map((tool) => (
    tool.name === "cluster_peer_send" ? { ...tool, description: "甲".repeat(PUBLIC_PEER_DESCRIPTION_CHARS_LIMIT + 1) } : tool
  ));
  const peerResult = checkSkillHygiene(tooLongPeer);
  assert.ok(hasCode(peerResult, "BUDGET_PUBLIC_PEER_DESCRIPTION"), `超长 peer description 应阻断：${codes(peerResult).join(",")}`);
  assert.equal(peerResult.coverage.tools.publicPeerDescriptionChars.cluster_peer_send, PUBLIC_PEER_DESCRIPTION_CHARS_LIMIT + 1);

  const tooLongSchema = repoInput();
  const task = tooLongSchema.tools.find((tool) => tool.name === "cluster_task");
  // 窄 schema 会压缩逐参数 description，因此用不会被压缩的根级 description 注入超长字符验证预算门禁。
  task.parameters.description = "长".repeat(2500);
  const schemaResult = checkSkillHygiene(tooLongSchema);
  assert.ok(schemaResult.coverage.tools.ownerTaskSchemaChars > OWNER_TASK_SCHEMA_CHARS_LIMIT);
  assert.ok(hasCode(schemaResult, "BUDGET_OWNER_TASK_SCHEMA"), `超长负责人窄 schema 应阻断：${codes(schemaResult).join(",")}`);
});

test("0040: 真 CLI main 走同一完整 loader，stdout 旧体检行不变且 stderr 报告新覆盖", () => {
  const child = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
  assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
  assert.match(
    child.stdout.trim(),
    /^skill hygiene ok: skill v\d+, manuals .*SKILL \d+\/8700 bytes, baseline \d+\/900 chars$/,
    "旧消费者依赖的成功 stdout 行必须保持原形态（新覆盖不污染 stdout）",
  );
  assert.match(child.stderr, /工具 description \d+ 个内部定义 \+ 5 个公开工具\/\d+ 个参数\/\d+ 字符/, "真 CLI 必须把内部定义和当前 5 个公开工具都算入覆盖");
  assert.match(child.stderr, /reference \d+ bytes（不加载）/, "非默认参考必须只作为独立输入审计，不算默认注入");
  assert.match(child.stderr, /rendered 手册 \d+ 本/);
  assert.match(child.stderr, /standingRulesBlock \d+ 字符/);
  assert.match(child.stderr, /自定义价值观完整渲染 \d+ 字符/);
  assert.match(child.stderr, /panel\/client 可见文案字面量 \d+\/\d+ 条/);
});
