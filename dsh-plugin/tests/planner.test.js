import assert from "node:assert/strict";
import test from "node:test";
import { profileModel } from "../lib/catalog.js";
import {
  DEFAULT_POLICY,
  MAX_PLAN_UNITS,
  buildPlan,
  decomposePrompt,
  missionComplete,
  normalizeUnitSpecs,
  nodePrompt,
  parseNodeResult,
  parsePlanOutput,
  planContract,
  preflightRequest,
  summarizeCampaign,
  validateDag,
} from "../lib/planner.js";

function model(provider, id, tier, extra = {}) {
  return profileModel({
    provider,
    model: id,
    name: id,
    info: { context: { contextWindow: 256000 }, inputModalities: ["text"] },
    override: { tier, costTier: 4 - tier, latencyTier: tier, ...extra },
  });
}

const CATALOG = [
  model("moonshot", "kimi-k3", 3),
  model("deepseek-official", "deepseek-v4.1-flash", 2),
  model("minimax", "minimax-m4", 2),
];

function request(over = {}) {
  return {
    objective: "整理三份审计结论并给出统一建议",
    workspace: { path: "/tmp/agent-cluster-test-ws", title: "test-ws", sessionId: "sess-root" },
    owner: { sessionId: "sess-root", name: "lead" },
    singleInterface: { sessionId: "sess-root" },
    stage: "S1",
    taskSpec: {
      uncertainty: "low",
      coupling: "independent",
      writeMode: "readOnly",
      risk: "r1",
      oracle: "machine",
      duration: "oneShot",
      shape: "homogeneous",
    },
    capacity: { execute: 4, integrate: 2, verify: 2, tool: 4 },
    policy: { nodeMode: "subagent", maxParallel: 2 },
    ...over,
  };
}

const UNITS = [
  { title: "结论一", prompt: "读 a.md 给结论" },
  { title: "结论二", prompt: "读 b.md 给结论" },
];

test("buildPlan: 依赖、模型快照、门与真实分母", () => {
  // 集成/验收节点由 lead 显式决定；本用例显式要两者。
  const { campaign, ok, errors } = buildPlan(
    request({ plan: { verify: true, integrate: { prompt: "合并三份审计结论并对齐口径" } } }),
    UNITS,
    CATALOG,
  );
  assert.deepEqual(errors, []);
  assert.equal(ok, true);
  assert.equal(campaign.status, "planned");
  assert.equal(campaign.topology, "deterministic");
  assert.deepEqual(campaign.nodes.map((n) => n.id), ["u1", "u2", "integrate", "verify"]);
  const [u1, u2, integrate, verify] = campaign.nodes;
  assert.deepEqual(integrate.deps, ["u1", "u2"]);
  assert.deepEqual(verify.deps, ["integrate"]);
  assert.deepEqual(verify.verifies, ["u1", "u2"]);
  assert.equal(campaign.units.length, 2);
  for (const node of campaign.nodes) {
    assert.ok(node.model && node.model.model, `${node.id} 必须固化模型`);
    assert.equal(typeof node.model.tier, "number");
    assert.ok(node.model.family);
    assert.ok(node.modelReason.length > 0);
    assert.ok(node.prompt.includes(campaign.objective));
  }
  // 生产者族互斥：u1/u2 选到不同族
  assert.notEqual(u1.model.family, u2.model.family);
  assert.equal(campaign.profile.concurrency, 2);
  assert.equal(campaign.gates.G0.ok, true);
  assert.equal(campaign.gates.G1.ok, true);
  assert.equal(campaign.gates.G2.ok, true);
  assert.equal(campaign.mission.complete, false);
  assert.equal(missionComplete(campaign).ok, false);
});

test("buildPlan: 验收族不足时退一步但把事实写进理由（不是静默通过）", () => {
  // 目录只有两个族、两个单元各占一个族时，验收节点没有独立族可用。
  const { campaign } = buildPlan(request({ plan: { verify: true } }), UNITS, CATALOG.slice(0, 2));
  const verify = campaign.nodes.find((n) => n.kind === "verify");
  assert.equal(verify.familyIndependent, false);
  assert.ok(verify.modelReason.includes("独立模型族不足"));
});

test("buildPlan: r3 强制 serialWorkflow + 人类审批，S1 直接挡住", () => {
  const req = request({
    plan: { verify: true },
    taskSpec: {
      uncertainty: "low",
      coupling: "independent",
      writeMode: "partitioned",
      risk: "r3",
      oracle: "machine",
      duration: "oneShot",
      shape: "homogeneous",
    },
  });
  const { campaign, ok } = buildPlan(req, UNITS, CATALOG);
  assert.equal(ok, false);
  assert.equal(campaign.topology, "serialWorkflow");
  assert.deepEqual(campaign.nodes.map((n) => n.id), ["u1", "u2", "verify", "audit"]);
  assert.deepEqual(campaign.nodes[1].deps, ["u1"]);
  assert.equal(campaign.profile.concurrency, 1);
  assert.equal(campaign.profile.approval, "human");
  assert.equal(campaign.gates.G1.ok, false);
  assert.ok(campaign.errors.some((e) => e.includes("writeMode") || e.includes("只读")));
});

test("buildPlan: plan.integrate 对象/字符串都不丢，节点 title/taskText 正确", () => {
  const object = buildPlan(
    request({ plan: { integrate: { title: "合并最终建议", prompt: "把三份结论合并成一份最终建议" } } }),
    UNITS,
    CATALOG,
  );
  assert.equal(object.ok, true, object.errors?.join("；"));
  const objectNode = object.campaign.nodes.find((node) => node.kind === "integrate");
  assert.equal(objectNode.title, "合并最终建议");
  assert.equal(objectNode.taskText, "把三份结论合并成一份最终建议");

  // 向后兼容：字符串输入归一成 { prompt }，默认标题不丢集成要求。
  const string = buildPlan(
    request({ plan: { integrate: "把三份结论合并成一份最终建议" } }),
    UNITS,
    CATALOG,
  );
  assert.equal(string.ok, true, string.errors?.join("；"));
  const stringNode = string.campaign.nodes.find((node) => node.kind === "integrate");
  assert.equal(stringNode.title, "集成上游产物");
  assert.equal(stringNode.taskText, "把三份结论合并成一份最终建议");
});

test("buildPlan: 单元自声明 r3/不可逆参与启动门控，S1 blocked、S4 可用", () => {
  const units = [
    { title: "部署上线", prompt: "执行不可逆部署", risk: "r3" },
    { title: "清理旧配置", prompt: "删除旧配置", reversible: false },
  ];
  const s1 = buildPlan(request({ plan: { units } }), units, CATALOG);
  assert.equal(s1.ok, false);
  assert.equal(s1.campaign.taskSpec.risk, "r3");
  const gate = s1.campaign.errors.find((e) => e.includes("需 S4 + 人类审批"));
  assert.ok(gate, s1.campaign.errors.join("；"));
  assert.match(gate, /单元 u1、u2 声明 r3\/不可逆/);
  assert.match(gate, /u1 声明 risk=r3/);
  assert.match(gate, /u2 声明 reversible=false/);

  // S4 + 人类审批路径保持可用：单元声明不把合法计划误杀。
  const s4 = buildPlan(
    request({ stage: "S4", plan: { units } }),
    units,
    CATALOG,
  );
  assert.equal(s4.ok, true, s4.errors?.join("；"));
  assert.equal(s4.campaign.profile.approval, "human");
});

test("needsForKind: readOnly 下 verify/audit 仍要求工具（不能被 toolAllowed:false 的模型选中）", () => {
  const { campaign } = buildPlan(request({ plan: { verify: true } }), UNITS, CATALOG);
  const verify = campaign.nodes.find((node) => node.kind === "verify");
  assert.equal(verify.need.requiresTools, true);
  const r3 = buildPlan(
    request({ plan: { verify: true }, taskSpec: { ...request().taskSpec, risk: "r3", writeMode: "partitioned" } }),
    UNITS,
    CATALOG,
  );
  const audit = r3.campaign.nodes.find((node) => node.kind === "audit");
  assert.equal(audit.need.requiresTools, true);
});

test("needsForKind: 强弱用 need.tier 表达，不再自动加 reasoning/coding 能力门槛", () => {
  const { campaign } = buildPlan(request(), UNITS, CATALOG);
  for (const node of campaign.nodes) {
    assert.equal(node.need.tier, 2, `${node.id} 用 tier 表达强弱门槛`);
    assert.deepEqual(node.need.requirements, [], `${node.id} 不应自动加 capability 门槛`);
  }
  const explicit = buildPlan(
    request(),
    [{ title: "带图单元", prompt: "看图给结论", capabilities: ["vision"] }, { title: "文字单元", prompt: "读文档给结论" }],
    CATALOG,
  );
  assert.equal(explicit.ok, false, "显式 capability 需求没模型满足时计划期 fail-closed");
  assert.ok(explicit.errors.some((e) => e.includes("vision 0 < required 2")), explicit.errors.join("；"));
  const u2 = explicit.campaign.nodes.find((node) => node.id === "u2");
  assert.deepEqual(u2.need.requirements, [], "没有显式 capabilities 的单元不产生能力门槛");
  assert.equal(u2.need.tier, 2);
});

test("autonomy: 显式非法值明确报错；未给出时按 policy.autonomy", () => {
  const bad = preflightRequest(request({ autonomy: "manual" }), {});
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes("unknown autonomy")));

  const strict = preflightRequest(request({ policy: { autonomy: "strict" } }), {});
  assert.equal(strict.ok, true, strict.errors.join("；"));
  const plan = buildPlan(request({ policy: { autonomy: "strict" } }), UNITS, CATALOG);
  assert.equal(plan.ok, true, plan.errors?.join("；"));
  assert.equal(plan.campaign.autonomy, "strict");

  // 非法值 blocked：campaign.autonomy 只是安全兜底，不把非法值当默认。
  const blocked = buildPlan(request({ autonomy: "manual" }), UNITS, CATALOG);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.campaign.autonomy, "auto");
});

test("risk fail-closed: 写任务缺 risk 计划期 blocked，纯只读仍默认 r1", () => {
  const writeRequest = request({
    stage: "S2",
    permission: "workspace",
    taskSpec: { ...request().taskSpec, risk: null, writeMode: "partitioned" },
  });
  const writePlan = buildPlan(writeRequest, UNITS, CATALOG);
  assert.equal(writePlan.ok, false);
  assert.ok(writePlan.errors.some((e) => e.includes("缺少 risk")));
  assert.equal(writePlan.campaign.taskSpec.risk, null, "写任务缺 risk 不能被默认成 r1");

  const unitScope = request({
    taskSpec: { ...request().taskSpec, risk: null },
    plan: { units: [{ title: "改文件", prompt: "写 src/a.js", writeScope: "src/" }] },
  });
  const unitScopePlan = buildPlan(unitScope, unitScope.plan.units, CATALOG);
  assert.equal(unitScopePlan.ok, false);
  assert.ok(unitScopePlan.errors.some((e) => e.includes("缺少 risk")));

  const readOnly = buildPlan(
    request({ taskSpec: { ...request().taskSpec, risk: null } }),
    UNITS,
    CATALOG,
  );
  assert.equal(readOnly.ok, true, readOnly.errors?.join("；"));
  assert.equal(readOnly.campaign.taskSpec.risk, "r1");
  assert.equal(readOnly.campaign.taskSpec.riskSource, "default-readonly");
});

test("buildPlan: 分母为 0 / 超出 spec 都拒绝", () => {
  const empty = buildPlan(request(), [], CATALOG);
  assert.equal(empty.ok, false);
  assert.ok(empty.errors.some((e) => e.includes("no units")));

  const overflow = buildPlan(
    request({ taskSpec: { ...request().taskSpec, units: 1, independentUnits: 1 } }),
    UNITS,
    CATALOG,
  );
  assert.equal(overflow.ok, false);
  assert.ok(overflow.errors.some((e) => e.includes("exceed")));
});

test("buildPlan: 没有合格模型时 G1 不过并给出逐条理由", () => {
  const tiny = model("x", "tiny", 1, { capabilities: { reasoning: 0, coding: 0 } });
  const { campaign, ok } = buildPlan(request(), UNITS, [tiny]);
  assert.equal(ok, false);
  assert.equal(campaign.gates.G1.ok, false);
  const check = campaign.gates.G1.checks.find((c) => c.name === "models selected");
  assert.equal(check.ok, false);
  assert.ok(campaign.errors.some((e) => e.includes("强度 1 < 要求 2")));
  assert.ok(campaign.errors.every((e) => !e.includes("reasoning")), "不能再出现插件自造的 reasoning 门槛");
});

test("nodePrompt: 依赖摘要与结果格式都在提示词里", () => {
  const { campaign } = buildPlan(request({ plan: { verify: true } }), UNITS, CATALOG);
  const verify = campaign.nodes.find((n) => n.kind === "verify");
  const prompt = nodePrompt({ campaign, node: verify, deps: [campaign.nodes[0]] });
  assert.ok(prompt.includes("独立验收者"));
  assert.ok(prompt.includes("u1"));
  assert.ok(prompt.includes('"acceptedUnitIds"'));
  assert.ok(prompt.includes('"blocking"'), "checks 示例必须带 blocking 字段");
  assert.ok(prompt.includes("只有真正必须通过的检查才标"), "必须注明只有真必须通过的检查才标 blocking:true");
  assert.ok(prompt.includes("不要替人类做 R2/R3 决定"));
  assert.ok(prompt.includes("可以用只读命令检查文件/证据"), "verify 必须能只读核对单元证据，不能只拿 integrate 摘要");
  assert.ok(prompt.includes("不要修改任何产物"), "verify 可以读但不许改产物");
  assert.ok(prompt.includes("被测/被审单元结果"), "verify/audit 提示词必须带全部 unit 证据");
  assert.ok(prompt.includes("只能包含一个 ```json 代码块"), "严格 envelope 需要唯一 JSON 输出");
});

test("nodePrompt: artifacts 输出契约可发现（可省略或 []，填写须为五字段真实元数据）（W66）", () => {
  const { campaign } = buildPlan(request({ plan: { verify: true, integrate: { prompt: "合并单元产物" } } }), UNITS, CATALOG);
  assert.equal(campaign.nodes.some((n) => n.kind === "integrate"), true);
  for (const kind of ["unit", "integrate", "verify"]) {
    const node = campaign.nodes.find((n) => n.kind === kind);
    assert.ok(node, `缺少 ${kind} 节点`);
    const prompt = nodePrompt({ campaign, node, deps: [] });
    assert.ok(prompt.includes("artifacts 可省略或写 []"), `${kind} prompt 未说明 artifacts 可省略或 []`);
    assert.ok(prompt.includes('"artifactId":"<标识符>"'), `${kind} prompt 缺少 artifactId 形状`);
    for (const field of ["workspaceId", "path", "hash", "bytes"]) {
      assert.ok(prompt.includes(`"${field}":`), `${kind} prompt 缺少 ${field} 字段示例`);
    }
    assert.ok(prompt.includes("64位小写sha256 hex"), `${kind} prompt 未说明 hash 格式`);
    assert.ok(prompt.includes("不要自造 {\"type\":\"file\",\"ref\":\"...\",\"note\":\"...\"}"), `${kind} prompt 未禁止把 evidence 对象写进 artifacts`);
    assert.ok(prompt.includes("strictEnvelope 拒收"), `${kind} prompt 未说明非法 artifacts 的失败后果`);
    // 原有 JSON 示例字段不被替换。
    for (const field of ['"acceptedUnitIds":["u1"]', '"groupAccepted":true', '"blocking":true']) {
      assert.ok(prompt.includes(field), `${kind} prompt 原有示例字段 ${field} 丢失`);
    }
  }
});

test("parseNodeResult: 容忍围栏与截断，解析不出就返回 null", () => {
  const text = [
    "结论：三份都完成。",
    "```json",
    JSON.stringify({
      status: "completed",
      summary: "三份审计结论一致",
      evidence: [{ type: "file", ref: "a.md", note: "第 3 节" }],
      acceptedUnitIds: ["u1", "u2"],
      checks: [{ name: "证据齐全", ok: true, detail: "3 份" }],
      pass: true,
    }),
    "```",
  ].join("\n");
  const parsed = parseNodeResult(text);
  assert.equal(parsed.status, "completed");
  assert.equal(parsed.summary, "三份审计结论一致");
  assert.deepEqual(parsed.acceptedUnitIds, ["u1", "u2"]);
  assert.equal(parseNodeResult("没有任何 JSON"), null);
});

test("parseNodeResult: 只认 fenced 块与整段纯 JSON，不从散文里截取 JSON 示例", () => {
  // (1) fenced 块：围栏前后有解释文字也认（围栏内容必须整段是 JSON）
  const fenced = parseNodeResult(
    "先说明一句。\n```json\n" +
      JSON.stringify({ status: "completed", summary: "fenced", pass: true }) +
      "\n```\n后记。",
  );
  assert.equal(fenced?.status, "completed");
  assert.equal(fenced?.summary, "fenced");

  // (2) 整段 trim 后就是纯 JSON：没有围栏也认
  const whole = parseNodeResult('{"status":"completed","summary":"whole","pass":true}');
  assert.equal(whole?.summary, "whole");

  // (3) 正文里夹着 JSON 示例：不得按 indexOf/lastIndexOf 截取，返回 null
  assert.equal(parseNodeResult('看这个示例：{"status":"completed","pass":true} 然后继续执行。'), null);
  assert.equal(parseNodeResult('前置说明 {"status":"completed","pass":true}'), null);
  assert.equal(parseNodeResult('{"status":"completed"} 这是解释'), null);

  // (4) 围栏未闭合（输出被截断）：仍能解析已收到的 JSON
  const truncated = parseNodeResult('```json\n{"status":"completed","summary":"cut","pass":true}');
  assert.equal(truncated?.summary, "cut");

  // 顶层必须是对象：数组/标量即使整段可解析也不当节点结果
  assert.equal(parseNodeResult('[{"status":"completed"}]'), null);
  assert.equal(parseNodeResult("42"), null);
});

test("parsePlanOutput: 只接受带 units 的计划", () => {
  const text = "```json\n" + JSON.stringify({
    summary: "拆成两个独立单元",
    topology: "deterministic",
    units: [{ title: "a", prompt: "pa" }, { title: "b", prompt: "pb" }],
    risks: ["证据可能不足"],
  }) + "\n```";
  const parsed = parsePlanOutput(text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.units.length, 2);
  assert.equal(parsePlanOutput("拆不动").ok, false);
  assert.equal(parsePlanOutput('{"units": []}').ok, false);
  assert.ok(decomposePrompt({ objective: "目标", workspace: { path: "/tmp/x" }, stage: "S1" }).includes("目标"));
});

test("decomposePrompt: 七构型速查说明静态调度真值（W66）", () => {
  const prompt = decomposePrompt({ objective: "目标", workspace: { path: "/tmp/x" }, stage: "S1" });
  for (const name of ["single", "mapReduce", "serialWorkflow", "dynamicDAG", "smallCell", "eventDriven", "deterministic"]) {
    assert.ok(prompt.includes(`- ${name}：`), `七值速查缺少 ${name}`);
  }
  assert.match(prompt, /不自动建 reduce\/汇总节点/);
  assert.match(prompt, /不会运行中加节点\/改边，也不会自动迭代/);
  assert.match(prompt, /强制 u1→u2→… 串行（忽略 dependsOn），并发 1/);
  assert.match(prompt, /cell1 不是 lead/);
  assert.match(prompt, /只用于持续监听/);
  assert.match(prompt, /「只读\+机检\+低不确定度」时的规则兜底/);
  assert.match(prompt, /禁止输出 iterative\/replan\/lead\/rounds/);
  assert.match(prompt, /别把每个文件\/应用拆成单单元 campaign/);
  // 构型与耦合冲突规则（W66）：显式图型 + 串链 coupling 会被拒，提示改用 independent 或显式串行。
  assert.match(prompt, /构型与耦合必须一致/);
  assert.match(prompt, /coupling 不能是 producerConsumer 或 reciprocal/);
  assert.match(prompt, /会强制 u1→u2→… 串链并覆盖 dependsOn、并发 1/);
  assert.match(prompt, /要自由 fan-out 请用 coupling:"independent"/);
  assert.match(prompt, /topology:"serialWorkflow"/);
  // 输出 JSON schema 行保持不变（文案改动不破坏契约）。
  assert.ok(prompt.includes('"topology":"single|mapReduce|serialWorkflow|dynamicDAG|smallCell|deterministic|eventDriven"'));
});

test("buildPlan: 多单元显式 canary:false 计划期拒绝，G2 canary 文案自解释（W66）", () => {
  const { campaign, ok } = buildPlan(request({ policy: { canary: false } }), UNITS, CATALOG);
  assert.equal(ok, false);
  assert.equal(campaign.status, "blocked");
  assert.equal(campaign.gates.G2.ok, false);
  const canaryCheck = campaign.gates.G2.checks.find((c) => c.name === "canary");
  assert.equal(canaryCheck.name, "canary");
  assert.equal(canaryCheck.ok, false);
  assert.ok(canaryCheck.detail.startsWith("false"), "保留原 String(policy.canary) 前缀");
  assert.match(canaryCheck.detail, /多单元必须 policy\.canary:true/);
  assert.match(canaryCheck.detail, /不要拆单绕过/);
  assert.ok(campaign.errors.some((e) => e.startsWith("canary: false（多单元必须")));
  // 单单元 canary:false 不被该门拒绝（首单元即全部）。
  const single = buildPlan(request({ policy: { canary: false } }), [UNITS[0]], CATALOG);
  assert.equal(single.campaign.gates.G2.checks.find((c) => c.name === "canary").ok, true);
  assert.equal(single.ok, true);
});

test("buildPlan: 显式矛盾构型（图型 topology + 串链 coupling）计划期 fail-closed，覆盖显式 dependsOn:[]（W66）", () => {
  const conflictUnits = [
    { title: "结论一", prompt: "读 a.md 给结论", dependsOn: [] },
    { title: "结论二", prompt: "读 b.md 给结论", dependsOn: [] },
  ];
  const dag = buildPlan(
    request({
      plan: { topology: "dynamicDAG" },
      taskSpec: { ...request().taskSpec, coupling: "producerConsumer" },
    }),
    conflictUnits,
    CATALOG,
  );
  assert.equal(dag.ok, false);
  assert.equal(dag.campaign.status, "blocked");
  assert.equal(dag.campaign.topology, "dynamicDAG", "显式 topology 不被静默替换");
  assert.equal(dag.campaign.gates.G1.ok, false);
  const g1Errors = dag.campaign.gates.G1.checks.find((c) => c.name === "errors empty");
  assert.equal(g1Errors.ok, false);
  assert.match(g1Errors.detail, /topology=dynamicDAG 与 coupling=producerConsumer 冲突/);
  const conflict = dag.errors.find((e) => e.startsWith("topology=dynamicDAG 与 coupling=producerConsumer 冲突"));
  assert.ok(conflict, `errors 缺少冲突自解释：${JSON.stringify(dag.errors)}`);
  assert.match(conflict, /会强制 u1→u2→… 串链并覆盖 dependsOn、并发 1/);
  assert.match(conflict, /topology="dynamicDAG" 按 dependsOn 调度的图型语义矛盾/);
  assert.match(conflict, /要自由 fan-out 请改用 coupling:"independent"/);
  assert.match(conflict, /把 topology 改为 "serialWorkflow" 明示串行/);
  assert.ok(dag.campaign.errors.some((e) => e.includes("topology=dynamicDAG 与 coupling=producerConsumer 冲突")));

  const mr = buildPlan(
    request({ plan: { topology: "mapReduce" }, taskSpec: { ...request().taskSpec, coupling: "reciprocal" } }),
    UNITS,
    CATALOG,
  );
  assert.equal(mr.ok, false);
  assert.equal(mr.campaign.status, "blocked");
  assert.equal(mr.campaign.gates.G1.ok, false);
  const mrConflict = mr.errors.find((e) => e.startsWith("topology=mapReduce 与 coupling=reciprocal 冲突"));
  assert.ok(mrConflict, `errors 缺少冲突自解释：${JSON.stringify(mr.errors)}`);
  assert.match(mrConflict, /independent/);
  assert.match(mrConflict, /topology 改为 "smallCell" 明示串行/);

  // deterministic 也是按 dependsOn 调度的图型标签：显式搭配串链 coupling 同样拒绝。
  const deterministic = buildPlan(
    request({ plan: { topology: "deterministic" }, taskSpec: { ...request().taskSpec, coupling: "producerConsumer" } }),
    UNITS,
    CATALOG,
  );
  assert.equal(deterministic.ok, false);
  assert.ok(deterministic.errors.some((e) => e.includes("topology=deterministic 与 coupling=producerConsumer 冲突")));
});

test("buildPlan: 图型 topology + independent 不受冲突规则影响；规则兜底与显式串行保持正常（W66）", () => {
  const explicitDag = buildPlan(
    request({ plan: { topology: "dynamicDAG" }, taskSpec: { ...request().taskSpec, coupling: "independent" } }),
    UNITS,
    CATALOG,
  );
  assert.equal(explicitDag.ok, true);
  assert.equal(explicitDag.campaign.status, "planned");
  assert.equal(explicitDag.campaign.topology, "dynamicDAG");
  assert.ok(explicitDag.errors.every((e) => !e.includes("冲突")), "independent 不应触发构型冲突");
  const mapReduce = buildPlan(
    request({ plan: { topology: "mapReduce" }, taskSpec: { ...request().taskSpec, coupling: "independent" } }),
    UNITS,
    CATALOG,
  );
  assert.equal(mapReduce.ok, true);
  assert.equal(mapReduce.campaign.topology, "mapReduce");

  // 规则兜底：producerConsumer → serialWorkflow，不误伤，仍强制串链并发 1。
  const auto = buildPlan(
    request({ taskSpec: { ...request().taskSpec, coupling: "producerConsumer" } }),
    UNITS,
    CATALOG,
  );
  assert.equal(auto.ok, true, `规则兜底被误伤：${JSON.stringify(auto.errors)}`);
  assert.equal(auto.campaign.topology, "serialWorkflow");
  assert.equal(auto.campaign.profile.topology, "serialWorkflow");
  assert.equal(auto.campaign.profile.concurrency, 1);
  const u1 = auto.campaign.nodes.find((n) => n.id === "u1");
  const u2 = auto.campaign.nodes.find((n) => n.id === "u2");
  assert.deepEqual(u1.deps, []);
  assert.deepEqual(u2.deps, ["u1"]);
  assert.ok(auto.errors.every((e) => !e.includes("冲突")));

  // 规则兜底：reciprocal → smallCell，同样不触发冲突。
  const autoReciprocal = buildPlan(
    request({ taskSpec: { ...request().taskSpec, coupling: "reciprocal" } }),
    UNITS,
    CATALOG,
  );
  assert.equal(autoReciprocal.ok, true, `reciprocal 规则兜底被误伤：${JSON.stringify(autoReciprocal.errors)}`);
  assert.equal(autoReciprocal.campaign.topology, "smallCell");
  assert.ok(autoReciprocal.campaign.nodes.some((n) => n.id === "cell1"));
  assert.ok(autoReciprocal.errors.every((e) => !e.includes("冲突")));

  // 显式串行 topology 搭配串链 coupling 合法（不是矛盾构型）。
  const explicitSerial = buildPlan(
    request({ plan: { topology: "serialWorkflow" }, taskSpec: { ...request().taskSpec, coupling: "producerConsumer" } }),
    UNITS,
    CATALOG,
  );
  assert.equal(explicitSerial.ok, true, `显式 serialWorkflow 被误伤：${JSON.stringify(explicitSerial.errors)}`);
  assert.equal(explicitSerial.campaign.topology, "serialWorkflow");
  assert.deepEqual(explicitSerial.campaign.nodes.find((n) => n.id === "u2").deps, ["u1"]);
  assert.ok(explicitSerial.errors.every((e) => !e.includes("冲突")));

  const explicitSmallCell = buildPlan(
    request({ plan: { topology: "smallCell" }, taskSpec: { ...request().taskSpec, coupling: "reciprocal" } }),
    UNITS,
    CATALOG,
  );
  assert.equal(explicitSmallCell.ok, true, `显式 smallCell 被误伤：${JSON.stringify(explicitSmallCell.errors)}`);
  assert.equal(explicitSmallCell.campaign.topology, "smallCell");
});

test("summarizeCampaign: 面板摘要包含真实分母与门", () => {
  const { campaign } = buildPlan(request(), UNITS, CATALOG);
  campaign.units[0].status = "accepted";
  campaign.units[0].producerEnded = true;
  campaign.units[0].verified = true;
  campaign.units[0].validated = true;
  campaign.units[0].evidenceComplete = true;
  const summary = summarizeCampaign(campaign);
  assert.equal(summary.id, campaign.id);
  assert.equal(summary.units, "1/2");
  assert.equal(summary.missionComplete, false);
  assert.deepEqual(Object.keys(summary.gates).sort(), ["G0", "G1", "G2"]);
  assert.equal(DEFAULT_POLICY.nodeMode, "session");
});

// ---------------------------------------------------------------------------
// P0-3 / W2-B2：计划契约与 DAG preflight（真分母、严格 dependsOn、真并行度）
// ---------------------------------------------------------------------------

test("units 分母：空数组在计划期被拒绝（真实分母不能为 0）", () => {
  const planned = buildPlan(request(), [], CATALOG);
  assert.equal(planned.ok, false);
  assert.equal(planned.campaign.status, "blocked");
  assert.ok(planned.errors.some((e) => /no units|units|分母/.test(e)));

  const normalized = normalizeUnitSpecs([], {});
  assert.equal(normalized.ok, false);
  assert.ok(normalized.errors.some((e) => /至少 1 个/.test(e)));
});

test("units 超上限：150 不再是计划上限，1000 合法、1001 拒绝", () => {
  assert.equal(MAX_PLAN_UNITS, 1000);
  const units = Array.from({ length: MAX_PLAN_UNITS + 1 }, (_, i) => ({ title: `单元 ${i + 1}`, prompt: `处理 ${i + 1}` }));
  const tooMany = normalizeUnitSpecs(units, {});
  assert.equal(tooMany.ok, false);
  assert.ok(tooMany.errors.some((e) => /超过计划上限 1000/.test(e)));

  const atLimit = normalizeUnitSpecs(units.slice(0, MAX_PLAN_UNITS), {});
  assert.equal(atLimit.ok, true);

  const preflight = preflightRequest({ ...request(), plan: { units } });
  assert.equal(preflight.ok, false);
  assert.ok(preflight.errors.some((e) => /超过计划上限 1000/.test(e)));
});

test("DAG：自依赖/越界/重复边逐条报错，不静默过滤", () => {
  const units = [
    { title: "a", prompt: "pa", dependsOn: [0] },
    { title: "b", prompt: "pb", dependsOn: [9] },
    { title: "c", prompt: "pc", dependsOn: ["u1", "u1"] },
  ];
  const normalized = normalizeUnitSpecs(units, {});
  assert.equal(normalized.ok, false);
  assert.ok(normalized.errors.some((e) => /不能依赖自己/.test(e)));
  assert.ok(normalized.errors.some((e) => /越界/.test(e)));
  assert.ok(normalized.errors.some((e) => /重复依赖/.test(e)));
  assert.deepEqual(normalized.units[2].dependsOn, ["u1"]);

  const planned = buildPlan(request(), units, CATALOG);
  assert.equal(planned.ok, false);
  assert.equal(planned.campaign.status, "blocked");
  assert.equal(planned.campaign.gates.G1.ok, false);
  assert.ok(planned.campaign.gates.G1.checks.some((c) => c.name === "errors empty" && c.ok === false));
  assert.equal(planned.campaign.gates.G1.checks.find((c) => c.name === "DAG").ok, true, "清洗后的 DAG 本身合法，问题已在 errors 中逐条列出");
});

test("DAG：检测依赖环并给出闭环路径", () => {
  const dag = validateDag([
    { id: "u1", dependsOn: ["u2"] },
    { id: "u2", dependsOn: ["u3"] },
    { id: "u3", dependsOn: ["u1"] },
  ]);
  assert.equal(dag.ok, false);
  assert.ok(dag.cycles.length > 0);
  assert.ok(dag.errors.some((e) => /依赖环/.test(e)));
  assert.deepEqual(dag.order, []);
});

test("单元元数据：未知 capability/risk、非布尔 reversible 都具体报错", () => {
  const normalized = normalizeUnitSpecs([
    { title: "a", prompt: "pa", capabilities: ["reasoning", "telepathy"] },
    { title: "b", prompt: "pb", risk: "r9" },
    { title: "c", prompt: "pc", reversible: "yes" },
  ], {});
  assert.equal(normalized.ok, false);
  assert.ok(normalized.errors.some((e) => /未知能力.*telepathy/.test(e)));
  assert.ok(normalized.errors.some((e) => /未知风险.*r9/.test(e)));
  assert.ok(normalized.errors.some((e) => /reversible 必须是布尔值/.test(e)));

  const okUnits = normalizeUnitSpecs([
    { title: "a", prompt: "pa", capabilities: ["reasoning"], risk: "r2", reversible: false, writeScope: ["src/a", "src/a"] },
  ], {});
  assert.equal(okUnits.ok, true, okUnits.errors.join("；"));
  assert.deepEqual(okUnits.units[0].capabilities, ["reasoning"]);
  assert.equal(okUnits.units[0].risk, "r2");
  assert.equal(okUnits.units[0].reversible, false);
  assert.deepEqual(okUnits.units[0].writeScope, ["src/a"]);
});

test("writeScope：可并行单元路径重叠 fail-closed，依赖链上的重叠允许", () => {
  const overlap = buildPlan(request(), [
    { title: "a", prompt: "pa", writeScope: "src/shared" },
    { title: "b", prompt: "pb", writeScope: "src/shared/b.js" },
  ], CATALOG);
  assert.equal(overlap.ok, false);
  assert.ok(overlap.errors.some((e) => /writeScope 冲突/.test(e)));
  assert.equal(overlap.campaign.gates.G1.ok, false);

  const serial = buildPlan(request(), [
    { title: "a", prompt: "pa", writeScope: "src/shared" },
    { title: "b", prompt: "pb", writeScope: "src/shared/b.js", dependsOn: ["u1"] },
  ], CATALOG);
  assert.equal(serial.ok, true, serial.errors.join("；"));
});

test("independentUnits：按拓扑层宽计算，声明不一致只记 notes 不挡计划", () => {
  const planned = buildPlan(request({
    taskSpec: { ...request().taskSpec, units: 3, independentUnits: 3 },
  }), [
    { title: "a", prompt: "pa" },
    { title: "b", prompt: "pb", dependsOn: ["u1"] },
    { title: "c", prompt: "pc", dependsOn: ["u2"] },
  ], CATALOG);
  assert.equal(planned.ok, true, planned.errors.join("；"));
  assert.equal(planned.campaign.plan.independentUnits, 1);
  assert.deepEqual(planned.campaign.plan.order, ["u1", "u2", "u3"]);
  assert.ok(planned.campaign.notes.some((n) => /independentUnits=3/.test(n)));

  const diamond = validateDag([
    { id: "u1" },
    { id: "u2", deps: ["u1"] },
    { id: "u3", deps: ["u1"] },
    { id: "u4", deps: ["u2", "u3"] },
  ]);
  assert.equal(diamond.ok, true);
  assert.equal(diamond.independentUnits, 2);
  assert.deepEqual(diamond.order, ["u1", "u2", "u3", "u4"]);
});

test("planRevision：由 revisions.planRevisionOf 生成，稳定且随计划内容变化", () => {
  const first = buildPlan(request(), UNITS, CATALOG).campaign;
  const second = buildPlan(request(), UNITS.map((unit) => ({ ...unit })), CATALOG).campaign;
  assert.match(first.plan.revision, /^pr_[0-9a-f]+$/);
  assert.equal(first.planRevision, first.plan.revision);
  assert.equal(first.plan.revision, second.plan.revision);

  const changed = buildPlan(request(), [UNITS[0], { ...UNITS[1], writeScope: "b.md" }], CATALOG).campaign;
  assert.notEqual(changed.plan.revision, first.plan.revision);
});

test("legacy：无 dependsOn/writeScope 的旧计划输出保持兼容", () => {
  const { campaign, ok, errors } = buildPlan(request(), UNITS, CATALOG);
  assert.equal(ok, true, errors.join("；"));
  // 新口径：lead 没要集成/验收就不生成节点（旧计划输出只保证单元与契约字段兼容）。
  assert.deepEqual(campaign.nodes.map((node) => node.id), ["u1", "u2"]);
  assert.equal(campaign.verification.mode, "unspecified");
  assert.equal(campaign.plan.source, "explicit");
  assert.equal(campaign.plan.unitCount, 2);
  assert.equal(campaign.plan.independentUnits, 2);
  const contract = planContract(campaign);
  assert.equal(contract.planRevision, campaign.plan.revision);
  assert.deepEqual(contract.units.map((unit) => unit.id), ["u1", "u2"]);
  assert.deepEqual(contract.units[0].writeScope, []);
  assert.equal(contract.units[0].risk, null);
  assert.equal(contract.verifyPrompt, "");
});

test("blocked：非法单元元数据给出具体可读原因并落在 G1", () => {
  const { campaign, ok, errors } = buildPlan(request(), [
    { title: "a", prompt: "pa", risk: "r9" },
  ], CATALOG);
  assert.equal(ok, false);
  assert.equal(campaign.status, "blocked");
  assert.ok(errors.some((e) => /未知风险/.test(e)));
  assert.match(campaign.blockedReason, /G1|未知风险/);
  assert.equal(campaign.gates.G1.ok, false);
});

test("preflightRequest：启动前把缺项/非法 policy 一次性说清", () => {
  const good = preflightRequest(request());
  assert.equal(good.ok, true, good.errors.join("；"));
  assert.ok(good.notes.some((n) => /规划会话/.test(n)));

  const bad = preflightRequest({
    ...request(),
    objective: "",
    workspace: {},
    policy: { maxParallel: 0, unknownKey: 1 },
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => /objective/.test(e)));
  assert.ok(bad.errors.some((e) => /workspace\.path/.test(e)));
  assert.ok(bad.errors.some((e) => /^policy: .*maxParallel/.test(e)));
  assert.ok(bad.errors.some((e) => /^policy: .*unknownKey/.test(e)));
});

test("preflightRequest：显式 units 做 DAG 与 writeScope 预检", () => {
  const taskSpec = { ...request().taskSpec, units: 2, independentUnits: 2 };
  const okPreflight = preflightRequest({ ...request(), taskSpec, plan: { units: UNITS } });
  assert.equal(okPreflight.ok, true, okPreflight.errors.join("；"));
  assert.ok(okPreflight.notes.some((n) => /DAG 拓扑序/.test(n)));

  const bad = preflightRequest({
    ...request(),
    taskSpec,
    plan: { units: [
      { title: "a", prompt: "pa", dependsOn: [0] },
      { title: "b", prompt: "pb" },
    ] },
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => /不能依赖自己/.test(e)));
});

test("parsePlanOutput：非法 dependsOn 报错而不是过滤后静默接受", () => {
  const bad = parsePlanOutput(JSON.stringify({
    units: [
      { title: "a", prompt: "pa", dependsOn: [0] },
      { title: "b", prompt: "pb", dependsOn: [5] },
    ],
  }));
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => /不能依赖自己/.test(e)));
  assert.ok(bad.errors.some((e) => /越界/.test(e)));

  const duplicate = parsePlanOutput(JSON.stringify({
    units: [
      { title: "a", prompt: "pa" },
      { title: "b", prompt: "pb", dependsOn: ["u1", "u1"] },
    ],
  }));
  assert.equal(duplicate.ok, false);
  assert.ok(duplicate.errors.some((e) => /重复依赖/.test(e)));

  const good = parsePlanOutput(JSON.stringify({
    units: [
      { title: "a", prompt: "pa" },
      { title: "b", prompt: "pb", dependsOn: ["u1"] },
    ],
  }));
  assert.equal(good.ok, true, good.errors.join("；"));
  assert.deepEqual(good.units[1].dependsOn, ["u1"]);
});

test("buildPlan：环依赖进入 blocked，错误里能直接看到闭环", () => {
  const planned = buildPlan(request(), [
    { title: "a", prompt: "pa", dependsOn: ["u2"] },
    { title: "b", prompt: "pb", dependsOn: ["u1"] },
  ], CATALOG);
  assert.equal(planned.ok, false);
  assert.equal(planned.campaign.status, "blocked");
  assert.ok(planned.errors.some((e) => /依赖环/.test(e)));
  assert.match(planned.campaign.blockedReason, /依赖环/);
});

test("planContract：稳定摘要字段齐全，campaign 与裸计划同源", () => {
  const campaign = buildPlan(request(), UNITS, CATALOG).campaign;
  const summary = planContract(campaign);
  assert.deepEqual(Object.keys(summary).sort(), ["integrate", "planRevision", "units", "verifyPrompt"]);
  assert.deepEqual(summary.units[0], {
    id: "u1",
    title: "结论一",
    deps: [],
    writeScope: [],
    risk: null,
    reversible: null,
    capabilities: [],
  });

  const raw = planContract({ units: [{ title: "x", prompt: "p", writeScope: "a" }], verifyPrompt: "v" });
  assert.equal(raw.planRevision, null);
  assert.deepEqual(raw.units[0].writeScope, ["a"]);
  assert.equal(raw.verifyPrompt, "v");
  assert.equal(raw.integrate, null);
});

// ---------------------------------------------------------------------------
// W11-51：验收独立家族按 catalog 可用家族数决策（单家族不再默认强制）
// ---------------------------------------------------------------------------

const DEEPSEEK_ONLY_CATALOG = [
  model("deepseek-official", "deepseek-v4.1-flash", 2),
  model("deepseek-official", "deepseek-v4.1-pro", 3),
  model("deepseek-backup", "deepseek-v4.1-flash", 2),
  model("deepseek-backup", "deepseek-v4.1-pro", 3),
];

function r2Request(over = {}) {
  return request({
    stage: "S3",
    taskSpec: {
      ...request().taskSpec,
      writeMode: "partitioned",
      risk: "r2",
    },
    ...over,
  });
}

test("verification：单一家族目录默认不强制独立验收家族（r2/r3 计划可过）", () => {
  const r2 = buildPlan(r2Request(), UNITS, DEEPSEEK_ONLY_CATALOG);
  assert.equal(r2.ok, true, r2.errors.join("；"));
  assert.equal(r2.campaign.verification.independentSession, true);
  assert.equal(r2.campaign.verification.requiresIndependentFamily, false);
  assert.ok(r2.campaign.notes.some((n) => /只有 1 个可用模型家族/.test(n)));
  // 单元/验收节点的 ModelNeed 仍是契约默认 false：家族独立只在 campaign.verification 上决策。
  for (const node of r2.campaign.nodes) {
    if (node.need) assert.equal(node.need.requiresIndependentFamily, false, `${node.id} need 不应被改写`);
  }

  const r3 = buildPlan(r2Request({
    stage: "S4",
    taskSpec: { ...request().taskSpec, writeMode: "partitioned", risk: "r3" },
  }), UNITS, DEEPSEEK_ONLY_CATALOG);
  assert.equal(r3.ok, true, r3.errors.join("；"));
  assert.equal(r3.campaign.verification.requiresIndependentFamily, false);
  assert.equal(r3.campaign.profile.topology, "serialWorkflow");
  assert.equal(r3.campaign.profile.approval, "human");
});

test("verification：显式 true 在单一家族目录计划期 fail-closed", () => {
  const planned = buildPlan(r2Request({ verification: { independentFamily: true } }), UNITS, DEEPSEEK_ONLY_CATALOG);
  assert.equal(planned.ok, false);
  assert.equal(planned.campaign.status, "blocked");
  assert.equal(planned.campaign.verification.requiresIndependentFamily, true);
  assert.ok(
    planned.errors.some((e) => e.includes("只有 1 个家族，无法满足独立验收家族")),
    planned.errors.join("；"),
  );
  assert.equal(planned.campaign.gates.G1.ok, false);
  assert.equal(planned.campaign.gates.G1.checks.find((c) => c.name === "errors empty").ok, false);
});

test("verification：多家族 r2 默认强制独立家族，显式 false / r1 关闭", () => {
  const r2 = buildPlan(r2Request(), UNITS, CATALOG);
  assert.equal(r2.ok, true, r2.errors.join("；"));
  assert.equal(r2.campaign.verification.requiresIndependentFamily, true);

  const explicitOn = buildPlan(r2Request({ verification: { independentFamily: true } }), UNITS, CATALOG);
  assert.equal(explicitOn.ok, true, explicitOn.errors.join("；"));
  assert.equal(explicitOn.campaign.verification.requiresIndependentFamily, true);

  const explicitOff = buildPlan(r2Request({ verification: { independentFamily: false } }), UNITS, CATALOG);
  assert.equal(explicitOff.ok, true, explicitOff.errors.join("；"));
  assert.equal(explicitOff.campaign.verification.requiresIndependentFamily, false);

  const r1 = buildPlan(request(), UNITS, CATALOG);
  assert.equal(r1.ok, true, r1.errors.join("；"));
  assert.equal(r1.campaign.verification.requiresIndependentFamily, false);
});

test("verification：catalog 兼容 {models: []}，缺省/null 不崩", () => {
  const objectCatalog = buildPlan(r2Request(), UNITS, { models: CATALOG });
  assert.equal(objectCatalog.ok, true, objectCatalog.errors.join("；"));
  assert.equal(objectCatalog.campaign.verification.requiresIndependentFamily, true);

  const singleObject = buildPlan(r2Request(), UNITS, { models: DEEPSEEK_ONLY_CATALOG });
  assert.equal(singleObject.campaign.verification.requiresIndependentFamily, false);

  for (const missing of [undefined, null, {}, { models: [] }]) {
    const planned = buildPlan(r2Request(), UNITS, missing);
    assert.equal(planned.campaign.verification.requiresIndependentFamily, false);
    assert.equal(planned.ok, false, "没有模型仍应 blocked（只是不因家族计算崩）");
    assert.ok(planned.errors.some((e) => /没有满足 TaskSpec 硬条件的模型/.test(e)), planned.errors.join("；"));
  }
});

test("verification：family 去重，忽略空/unknown 与不可用模型", () => {
  const duplicated = [
    ...DEEPSEEK_ONLY_CATALOG,
    { ...DEEPSEEK_ONLY_CATALOG[0], family: "" },
    { ...DEEPSEEK_ONLY_CATALOG[1], family: "unknown" },
    { ...DEEPSEEK_ONLY_CATALOG[2], family: "DeepSeek" },
    { ...model("moonshot", "kimi-k3", 3), available: false },
  ];
  const planned = buildPlan(r2Request(), UNITS, duplicated);
  assert.equal(planned.ok, true, planned.errors.join("；"));
  assert.equal(planned.campaign.verification.requiresIndependentFamily, false);
  assert.ok(planned.campaign.notes.some((n) => /只有 1 个可用模型家族/.test(n)));

  const unknownOnly = [
    { ...DEEPSEEK_ONLY_CATALOG[0], family: "" },
    { ...DEEPSEEK_ONLY_CATALOG[1], family: "unknown" },
  ];
  const explicit = buildPlan(r2Request({ verification: { independentFamily: true } }), UNITS, unknownOnly);
  assert.equal(explicit.ok, false);
  assert.ok(
    explicit.errors.some((e) => e.includes("只有 0 个家族，无法满足独立验收家族")),
    explicit.errors.join("；"),
  );
});

// ---------------------------------------------------------------------------
// W25-A：节点三档硬权限（readonly/workspace/full）
// ---------------------------------------------------------------------------

test("权限：S1 默认只读，S2 写任务默认 workspace，显式 full 仅 S3/S4", () => {
  const s1 = buildPlan(request({ plan: { verify: true } }), UNITS, CATALOG);
  assert.equal(s1.ok, true, s1.errors.join("；"));
  assert.equal(s1.campaign.permission, "readonly");
  assert.equal(s1.campaign.requestSnapshot.permission, "readonly");
  for (const node of s1.campaign.nodes) assert.equal(node.permission, "readonly");
  assert.deepEqual(s1.campaign.units.map((u) => u.permission), ["readonly", "readonly"]);

  const s2 = buildPlan(request({
    plan: { verify: true, integrate: { prompt: "合并单元产物" } },
    stage: "S2",
    taskSpec: { ...request().taskSpec, writeMode: "partitioned" },
  }), UNITS, CATALOG);
  assert.equal(s2.ok, true, s2.errors.join("；"));
  assert.equal(s2.campaign.permission, "workspace");
  assert.equal(s2.campaign.nodes.find((n) => n.kind === "unit").permission, "workspace");
  assert.equal(s2.campaign.nodes.find((n) => n.kind === "integrate").permission, "workspace");
  assert.equal(s2.campaign.nodes.find((n) => n.kind === "verify").permission, "readonly");

  const full = buildPlan(r2Request({ permission: "full", plan: { verify: true } }), UNITS, CATALOG);
  assert.equal(full.ok, true, full.errors.join("；"));
  assert.equal(full.campaign.permission, "full");
  assert.equal(full.campaign.nodes.find((n) => n.kind === "unit").permission, "full");
  assert.equal(full.campaign.nodes.find((n) => n.kind === "verify").permission, "readonly");
  assert.equal(full.campaign.nodes.find((n) => n.kind === "audit").permission, "readonly");

  const denied = buildPlan(request({ permission: "full" }), UNITS, CATALOG);
  assert.equal(denied.ok, false);
  assert.ok(denied.errors.some((text) => text.includes("full 仅允许 S3/S4")), denied.errors.join("；"));
  assert.equal(denied.campaign.permission, "readonly", "非法 full 回落到推断值，不把 full 写进计划");
});

test("权限：unit 不得高于 campaign；低权限单元覆盖生效", () => {
  const denied = buildPlan(request({
    stage: "S2",
    permission: "workspace",
    taskSpec: { ...request().taskSpec, writeMode: "partitioned" },
  }), [
    { title: "甲", prompt: "做甲", permission: "full" },
    { title: "乙", prompt: "做乙" },
  ], CATALOG);
  assert.equal(denied.ok, false);
  assert.ok(denied.errors.some((text) => text.includes("u1: permission full 高于 campaign workspace")), denied.errors.join("；"));
  assert.equal(denied.campaign.nodes.find((n) => n.id === "u1").permission, "workspace");

  const lower = buildPlan(request({
    stage: "S2",
    taskSpec: { ...request().taskSpec, writeMode: "partitioned" },
  }), [
    { title: "甲", prompt: "做甲", permission: "readonly" },
    { title: "乙", prompt: "做乙", permission: "workspace" },
  ], CATALOG);
  assert.equal(lower.ok, true, lower.errors.join("；"));
  assert.equal(lower.campaign.nodes.find((n) => n.id === "u1").permission, "readonly");
  assert.equal(lower.campaign.nodes.find((n) => n.id === "u2").permission, "workspace");
  assert.deepEqual(lower.campaign.units.map((u) => u.permission), ["readonly", "workspace"]);
});

test("权限：normalizeUnitSpecs 接受别名并拒绝未知值，preflight 同步校验", () => {
  const normalized = normalizeUnitSpecs([
    { title: "甲", prompt: "做甲", permission: "read-only" },
    { title: "乙", prompt: "做乙", permission: "workspace-write" },
  ]);
  assert.equal(normalized.ok, true, normalized.errors.join("；"));
  assert.deepEqual(normalized.units.map((u) => u.permission), ["readonly", "workspace"]);

  const invalid = normalizeUnitSpecs([{ title: "甲", prompt: "做甲", permission: "root" }]);
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.some((text) => text.includes("未知权限") && text.includes("readonly/workspace/full")));

  const preflight = preflightRequest(request({
    permission: "danger-full-access",
    taskSpec: { ...request().taskSpec, writeMode: "partitioned" },
  }));
  assert.equal(preflight.ok, false);
  assert.ok(preflight.errors.some((text) => text.includes("full 仅允许 S3/S4")));
  assert.equal(preflight.permission, "readonly");
});

test("lead 决定：默认不生成集成/验收节点，验收归属记 unspecified", () => {
  const { campaign, ok } = buildPlan(request(), UNITS, CATALOG);
  assert.equal(ok, true, campaign.errors.join("；"));
  assert.deepEqual(campaign.nodes.map((node) => node.kind), ["unit", "unit"]);
  assert.equal(campaign.verification.mode, "unspecified");
  assert.equal(campaign.verification.decidedBy, "lead");
});

test("lead 决定：plan.integrate 显式给才建集成节点", () => {
  const withIntegrate = buildPlan(request({ plan: { integrate: { prompt: "合并 u1/u2 产物" } } }), UNITS, CATALOG);
  assert.equal(withIntegrate.ok, true, withIntegrate.errors.join("；"));
  assert.deepEqual(withIntegrate.campaign.nodes.map((n) => n.id), ["u1", "u2", "integrate"]);
  const emptySpec = buildPlan(request({ plan: { integrate: "" } }), UNITS, CATALOG);
  assert.deepEqual(emptySpec.campaign.nodes.map((n) => n.id), ["u1", "u2"]);
});

test("lead 决定：plan.verify=false 记 lead-self（仅未验证，不是独立验收）", () => {
  const { campaign, ok } = buildPlan(request({ plan: { verify: false } }), UNITS, CATALOG);
  assert.equal(ok, true, campaign.errors.join("；"));
  assert.deepEqual(campaign.nodes.map((n) => n.kind), ["unit", "unit"]);
  assert.equal(campaign.verification.mode, "lead-self");
});

test("lead 决定：plan.verify 非布尔值 fail-closed", () => {
  const { ok, campaign } = buildPlan(request({ plan: { verify: "yes" } }), UNITS, CATALOG);
  assert.equal(ok, false);
  assert.ok(campaign.errors.some((e) => e.includes("plan.verify 必须是布尔值")), campaign.errors.join("；"));
});

test("missionComplete: lead-self 只记未验证，单元完成+证据齐全也不收口", () => {
  const campaign = {
    verification: { mode: "lead-self" },
    units: [{ id: "u1", status: "completed", producerEnded: true, evidenceComplete: true, verified: false, validated: false }],
    nodes: [],
  };
  const result = missionComplete(campaign);
  assert.equal(result.ok, false);
  assert.equal(result.verificationMode, "lead-self");
  assert.deepEqual(result.missing, ["u1"]);
  assert.equal(campaign.units[0].verified, false, "不得把 verified 伪造成 true");
});

test("写模式收口：单元声明 writeScope 但未传 writeMode → 计划期 blocked（write_mode_required）", () => {
  const spec = { ...request().taskSpec, writeMode: undefined };
  const { ok, campaign } = buildPlan(
    { ...request(), taskSpec: spec, plan: { units: [{ title: "写", prompt: "改 a.md", writeScope: ["a.md"] }] } },
    [{ title: "写", prompt: "改 a.md", writeScope: ["a.md"] }],
    CATALOG,
  );
  assert.equal(ok, false);
  assert.equal(campaign.status, "blocked");
  assert.ok(campaign.errors.some((e) => e.startsWith("write_mode_required")), campaign.errors.join("；"));
  assert.match(campaign.errors.join("；"), /writeScope/);
});

test("权限只降不升：readOnly campaign 不得派 workspace 单元（0014 v2 L1）", () => {
  const unit = { title: "写线上", prompt: "改配置", permission: "workspace" };
  const { ok, campaign } = buildPlan(
    request({ permission: "readonly", plan: { units: [unit] } }),
    [unit],
    CATALOG,
  );
  assert.equal(ok, false);
  assert.equal(campaign.status, "blocked");
  assert.match(campaign.errors.join("；"), /permission workspace 高于 campaign readonly/);
});

test("权限只降不升：readOnly campaign 可以派 readOnly 单元", () => {
  const unit = { title: "只读", prompt: "读 a.md", permission: "readonly" };
  const { ok, campaign } = buildPlan(
    request({ permission: "readonly", plan: { units: [unit] } }),
    [unit],
    CATALOG,
  );
  assert.equal(ok, true, campaign && campaign.errors && campaign.errors.join("；"));
});

test("写模式收口：写任务显式给 writeMode 正常立项", () => {
  const { ok, campaign } = buildPlan(
    { ...request(), stage: "S2", taskSpec: { ...request().taskSpec, writeMode: "partitioned" }, plan: { units: [{ title: "写", prompt: "改 a.md", writeScope: ["a.md"] }] } },
    [{ title: "写", prompt: "改 a.md", writeScope: ["a.md"] }],
    CATALOG,
  );
  assert.equal(ok, true, campaign.errors.join("；"));
  assert.equal(campaign.taskSpec.writeMode, "partitioned");
  assert.equal(campaign.permission, "workspace");
});
