// b27 通用化：skill-first/构型 hint + mapreduce 分片进度提醒 + SKILL/lead 手册固化。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { constructTaskHints } from "../lib/tools.js";
import { buildMapReduceProgressLines, installSkill, maybeInjectObjectiveAlignmentOnScheduleWake } from "../lib/index.js";

test("构型建议：多域名/批量同构 goal 配 single 时非阻塞建议 batch/team；高 workerLimit 提示全局并发上限 10；长 goal 缺 skill 提示", () => {
  const sharded = constructTaskHints({ config: "single", goal: "对 app.example.com、api.example.com、m.example.com 三个域名逐个做白盒裁决并闭环" });
  assert.ok(sharded.some((h) => h.code === "construction_suggests_batch_or_team"));

  const single = constructTaskHints({ config: "single", goal: "在线验证单点接口" });
  assert.equal(single.length, 0);

  const high = constructTaskHints({ config: "single", teamId: "team-1", goal: "做离线配包", boundary: { workerLimit: 4 } });
  assert.ok(high.some((h) => h.code === "worker_limit_high" && /并发上限 10/.test(h.text)));

  const longGoal = "这是一条很长的任务说明，用来验证派单任务书是否需要显式提及要加载的技能名称，以及只写应用自身数据这一约定。";
  const missingSkill = constructTaskHints({ config: "single", goal: longGoal });
  assert.ok(missingSkill.some((h) => h.code === "skill_refs_should_be_named"));
  const withSkill = constructTaskHints({ config: "single", goal: "加载 skill：kb-public-screening。\n" + longGoal });
  assert.equal(withSkill.some((h) => h.code === "skill_refs_should_be_named"), false);
});

test("mapreduce 分片进度摘要：活跃团队 completed/running/failed 与空闲可补派估算 + 运行中任务节点状态 + reduce/时间盒提示", () => {
  const engine = {
    teamRoster: { list: () => [
      { id: "t1", name: "分片测试团", status: "active", workspaceId: "ws1", maxWorkers: 3, assignments: [{ state: "completed" }, { state: "completed" }, { state: "running" }, { state: "failed" }] },
      { id: "t2", name: "已撤团队", status: "retired", workspaceId: "ws1", maxWorkers: 5, assignments: [{ state: "completed" }] },
    ] },
    store: {
      listCampaigns: () => [{ id: "c-batch-1", status: "running", workspaceId: "ws1" }],
      getCampaign: () => ({ id: "c-batch-1", config: "batch", taskEntry: { items: [{}, {}, {}, {}] }, nodes: [{ state: "completed" }, { state: "completed" }, { state: "running" }, { state: "failed" }] }),
    },
  };
  const lines = buildMapReduceProgressLines(engine, new Set(["ws1"]));
  const text = lines.join("\n");
  assert.match(text, /团队「分片测试团」/);
  assert.match(text, /completed=2 \/ running=1 \/ failed=1/);
  assert.match(text, /maxWorkers=3/);
  assert.match(text, /空闲可补派估算≈2/);
  assert.match(text, /c-batch-1（batch）/);
  assert.match(text, /total=4/);
  assert.match(text, /reduce 时机/);
  assert.match(text, /abandonPendingMembers:true/);
  assert.doesNotMatch(text, /已撤团队/);
  assert.deepEqual(buildMapReduceProgressLines({ teamRoster: { list: () => [] }, store: { listCampaigns: () => [] } }, new Set(["ws1"])), []);
});

test("定时唤醒自检卡携带 mapreduce 分片进度与 reduce 提示", () => {
  const injected = [];
  const agent = { id: "owner-b27", status: "running", inject(m) { injected.push(m); } };
  const engine = {
    teamRoster: { list: () => [{ id: "t1", name: "分片测试团", status: "active", workspaceId: "ws1", maxWorkers: 2, assignments: [{ state: "completed" }, { state: "running" }] }] },
    store: { listCampaigns: () => [{ id: "c-batch-1", status: "running", workspaceId: "ws1" }], getCampaign: () => ({ id: "c-batch-1", config: "batch", taskEntry: { items: [{}, {}] }, nodes: [{ state: "completed" }, { state: "running" }] }) },
    projectOwners: { findActiveBySession: () => [{ workspaceId: "ws1" }] },
    isProjectOwnerStoodDown: () => false,
    workMetrics: () => ({ projects: [{ workspaceId: "ws1", goal: "全量闭环 120", northStar: { label: "闭环", value: 100, unit: "个" } }] }),
  };
  const ctx = { get: (n) => (n === "agents" ? { get: (id) => (id === "owner-b27" ? agent : null) } : null) };
  const event = { type: "user/message", seq: 7, data: { message: { role: "user", source: { kind: "schedule" }, content: [{ type: "text", text: "定时唤醒" }] } } };
  const ok = maybeInjectObjectiveAlignmentOnScheduleWake({ ctx, engine, session: { id: "owner-b27", header: {} }, event });
  assert.equal(ok, true);
  assert.equal(injected.length, 1);
  const msg = injected[0];
  assert.equal(msg.source.kind, "plugin-objective-align");
  const body = msg.content[0].text;
  assert.match(body, /主目标 goal：全量闭环 120/);
  assert.match(body, /运行中团队\/分片进度与 reduce 提示/);
  assert.match(body, /分片测试团/);
  assert.match(body, /c-batch-1（batch）/);
  assert.match(body, /reduce 时机/);
});

test("SKILL 与 lead 手册固化派单/构型规约且版本一致", () => {
  const skill = readFileSync(new URL("../skill/agent-cluster/SKILL.md", import.meta.url), "utf8");
  assert.ok(Buffer.byteLength(skill, "utf8") <= 8700, "SKILL 不超过 8700 字节预算");
  assert.match(skill, /## 派单速查/);
  assert.match(skill, /派单任务书写规则要点/);
  assert.match(skill, /规则合并不追加/);
  assert.match(skill, /subagent 总并发上限 10/);
  assert.match(skill, /workerLimit 建议 1～2/);
  assert.match(skill, /reference\/mapreduce\.md/);
  const reference = readFileSync(new URL("../skill/agent-cluster/reference/mapreduce.md", import.meta.url), "utf8");
  assert.match(reference, /MapReduce 标准/);
  assert.match(reference, /原子领片|原子领取/);
  assert.match(reference, /唯一写入者|唯一写者/);
  assert.match(reference, /终态/);
  const lead = readFileSync(new URL("../skill/manuals/lead.md", import.meta.url), "utf8");
  assert.match(lead, /<!-- manual: id=lead role=lead version=10 -->/);
  assert.match(lead, /派单与规则引用/);
  assert.match(lead, /任务书附带的规则文本或工作区规则文件/);
  assert.match(lead, /MapReduce 领片与写边界/);
  assert.match(lead, /reference\/mapreduce\.md/);
});

test("abandonPendingMembers 经 cluster_task action=report 真实可达：Leader 白名单与 schema 含该参、转发分支不丢参；提示词统一用可用的 cluster_task action=report", async () => {
  const { ROLE_ACTION_PARAMS } = await import("../lib/role-tool-profile.js");
  assert.ok(ROLE_ACTION_PARAMS.leader.report.includes("abandonPendingMembers"));
  const schemasSrc = readFileSync(new URL("../lib/tools-schemas.js", import.meta.url), "utf8");
  const reportSrc = readFileSync(new URL("../lib/tools-task-report.js", import.meta.url), "utf8");
  assert.match(schemasSrc, /abandonPendingMembers: \{ type: "boolean"/);
  assert.match(reportSrc, /input\.abandonPendingMembers !== undefined \? \{ abandonPendingMembers: input\.abandonPendingMembers \}/);
  const skill = readFileSync(new URL("../skill/agent-cluster/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /cluster_task action=report kind=completed 收口（带 text\/evidence）/);
  assert.doesNotMatch(skill, /cluster_team_report/);
  const engineSrc = readFileSync(new URL("../lib/engine.js", import.meta.url), "utf8");
  assert.doesNotMatch(engineSrc, /用 cluster_team_report/);
  assert.match(engineSrc, /用 cluster_task action=report 确认\/补齐最终 kind=completed/);
});


test("items 重复提示 + workQueue 分片状态进入定时提醒 + installSkill 安装 reference 供渐进披露", () => {
  const dup = constructTaskHints({ config: "batch", items: ["app-a", "app-a"], goal: "加载 skill：kb-x" });
  assert.ok(dup.some((h) => h.code === "items_duplicate"));
  const nodup = constructTaskHints({ config: "batch", items: ["app-a", "app-b"], goal: "加载 skill：kb-x" });
  assert.ok(!nodup.some((h) => h.code === "items_duplicate"));

  const engine = {
    teamRoster: { list: () => [] },
    store: {
      listCampaigns: () => [{ id: "c-wq-1", status: "running", workspaceId: "ws1" }],
      getCampaign: () => ({
        id: "c-wq-1", config: "batch", taskEntry: { items: ["app-a", "app-b", "app-c"] },
        nodes: [{ state: "completed" }],
        workQueue: {
          items: { "app-a": { state: "verified" }, "app-b": { state: "delivered" }, "app-c": { state: "open" } },
          claims: { c1: { state: "active" }, c2: { state: "completed" } },
        },
      }),
    },
  };
  const lines = buildMapReduceProgressLines(engine, new Set(["ws1"]));
  const text = lines.join("\n");
  assert.match(text, /工作池 c-wq-1：分片 total=3/);
  assert.match(text, /verified=1/);
  assert.match(text, /delivered=1/);
  assert.match(text, /open=1/);
  assert.match(text, /活动 claims=1/);
  assert.match(text, /cluster_task action=report kind=completed/);
  assert.doesNotMatch(text, /team_report completed/);

  const home = mkdtempSync(path.join(tmpdir(), "ac-b27-home-"));
  const stateDir = mkdtempSync(path.join(tmpdir(), "ac-b27-state-"));
  const installed = installSkill({ home, stateDir, instanceId: "b27-test", applyId: "a1" });
  assert.equal(installed.ok, true, JSON.stringify(installed));
  const refPath = path.join(path.dirname(installed.path), "reference", "mapreduce.md");
  assert.equal(existsSync(refPath), true);
  assert.match(readFileSync(refPath, "utf8"), /MapReduce 标准/);
});
