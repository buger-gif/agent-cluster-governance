#!/usr/bin/env node
// MapReduce 标准 bench：渐进披露/预算/提示/进度提醒/原子领片/安装自测。退出码 1=未通过。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { constructTaskHints } from "../lib/tools.js";
import { applyWorkQueue, workQueueNext } from "../lib/work-queue.js";
import { buildMapReduceProgressLines, installSkill } from "../lib/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function runMapReduceBench() {
  const cases = [];
  const runCase = async (name, fn) => {
    try {
      const detail = await fn();
      cases.push({ name, ok: true, detail: detail || "" });
    } catch (error) {
      cases.push({ name, ok: false, error: String(error?.message || error) });
    }
  };

  await runCase("skill_progressive_disclosure", () => {
    const skill = readFileSync(path.join(ROOT, "skill/agent-cluster/SKILL.md"), "utf8");
    const bytes = Buffer.byteLength(skill, "utf8");
    assert.ok(bytes <= 8700, `SKILL ${bytes} 字节超过 8700 预算`);
    assert.match(skill, /reference\/mapreduce\.md/);
    assert.match(skill, /reference\/full-manual\.md/);
    for (const name of ["agent-scheduling.md", "project-owner-ops.md"]) {
      assert.match(skill, new RegExp(name.replace(".", "\\.")), `SKILL lacks pointer to ${name}`);
      assert.equal(existsSync(path.join(ROOT, "skill/agent-cluster/reference", name)), true, `missing reference ${name}`);
    }
    assert.match(skill, /`prompt-craft` skill/, "SKILL lacks prompt-craft pointer");
    for (const name of ["project-skill-authoring.md", "prompt-hygiene-and-bench.md", "skill-steward.md"]) {
      assert.equal(existsSync(path.join(ROOT, "skill/prompt-craft/reference", name)), true, `missing prompt-craft reference ${name}`);
      assert.match(readFileSync(path.join(ROOT, "skill/prompt-craft/SKILL.md"), "utf8"), new RegExp(name.replace(".", "\\.")), `prompt-craft SKILL lacks pointer ${name}`);
    }
    assert.match(skill, /batch\(items\)/);
    assert.match(skill, /subagent 总并发上限 10/);
    const refPath = path.join(ROOT, "skill/agent-cluster/reference/mapreduce.md");
    assert.equal(existsSync(refPath), true);
    const ref = readFileSync(refPath, "utf8");
    assert.ok(Buffer.byteLength(ref, "utf8") >= 1500);
    for (const [label, re] of [
      ["原子领片", /原子领片|原子领取/], ["唯一写者", /唯一写入者|唯一写者/], ["终态输入", /终态/],
      ["幂等合并", /幂等/], ["隔离清单", /隔离清单/], ["快照 hash", /hash/i], ["换血", /fire.?hire|换新 Leader/],
    ]) assert.match(ref, re, `reference 缺 ${label}`);
    return `SKILL ${bytes}B / reference ${Buffer.byteLength(ref, "utf8")}B`;
  });

  await runCase("lead_manual", () => {
    const lead = readFileSync(path.join(ROOT, "skill/manuals/lead.md"), "utf8");
    assert.match(lead, /MapReduce 领片与写边界/);
    assert.match(lead, /reference\/mapreduce\.md/);
    assert.match(lead, /next.*原子领片/);
    return "lead manual clauses ok";
  });

  await runCase("construction_hints", () => {
    const dup = constructTaskHints({ config: "batch", items: ["app-a", "app-a"], goal: "加载 skill：kb-x" });
    assert.ok(dup.some((h) => h.code === "items_duplicate"));
    const nodup = constructTaskHints({ config: "batch", items: ["app-a", "app-b"], goal: "加载 skill：kb-x" });
    assert.ok(!nodup.some((h) => h.code === "items_duplicate"));
    const sharded = constructTaskHints({ config: "single", goal: "对 app.example.com、api.example.com、m.example.com 三个域名逐个做白盒裁决" });
    const suggest = sharded.find((h) => h.code === "construction_suggests_batch_or_team");
    assert.ok(suggest);
    assert.match(suggest.text, /batch\(items\)/);
    assert.match(suggest.text, /固定预分片/);
    assert.doesNotMatch(suggest.text, /teamId\+workerLimit 分片直写\+定时 reduce/);
    return "duplicate/suggest hints ok（仅推 batch(items)，teamId 只固定预分片）";
  });

  await runCase("progress_reminder", () => {
    const engine = {
      teamRoster: { list: () => [{ id: "t1", name: "bench-team", status: "active", workspaceId: "ws1", maxWorkers: 2, assignments: [{ state: "completed" }, { state: "running" }] }] },
      store: {
        listCampaigns: () => [{ id: "c-bench", status: "running", workspaceId: "ws1" }],
        getCampaign: () => ({
          id: "c-bench", config: "batch", taskEntry: { items: ["app-a", "app-b", "app-c"] }, nodes: [{ state: "completed" }, { state: "running" }],
          workQueue: {
            items: { "app-a": { state: "verified" }, "app-b": { state: "delivered" }, "app-c": { state: "open" } },
            claims: { c1: { state: "active" }, c2: { state: "completed" } },
          },
        }),
      },
    };
    const text = buildMapReduceProgressLines(engine, new Set(["ws1"])).join("\n");
    assert.match(text, /团队「bench-team」/);
    assert.match(text, /工作池 c-bench：分片 total=3/);
    assert.match(text, /verified=1/);
    assert.match(text, /活动 claims=1/);
    assert.match(text, /reduce 时机/);
    assert.match(text, /cluster_task action=report kind=completed/);
    assert.doesNotMatch(text, /team_report completed/);
    return "progress + reduce hint ok";
  });

  await runCase("workqueue_atomic_claim", () => {
    const now = "2026-12-27T13:00:00.000Z";
    const nowMs = Date.parse(now);
    const wsPath = mkdtempSync(path.join(tmpdir(), "ac-bench-ws-"));
    const campaign = {
      id: "c-bench-wq", title: "bench", objective: "bench", status: "running", stage: "S2", workspaceId: "ws1",
      workspace: { id: "ws1", path: wsPath },
      createdAt: now, updatedAt: now,
      nodes: ["u1", "u2", "u3"].map((id) => ({ id, kind: "unit", status: "pending" })),
      units: ["u1", "u2", "u3"].map((id) => ({ id, status: "pending" })),
      reports: [], policy: {}, supervisor: null,
    };
    const applied = applyWorkQueue(campaign, { items: ["app-a", "app-b", "app-c"], doneWhen: "各片产出可复核证据", now });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    const owner = (id) => ({ kind: "team", id, sessionId: `s-${id}` });
    const claimed = [];
    for (const id of ["teamA", "teamB", "teamC"]) {
      const r = workQueueNext(campaign, { owner: owner(id), ownerKey: `team:${id}`, teamId: id, sessionId: `s-${id}`, limit: 1, nowMs });
      assert.equal(r.ok, true, JSON.stringify(r));
      claimed.push(r.itemId);
    }
    assert.equal(new Set(claimed).size, 3, `三队领到不同片：${claimed.join(",")}`);
    assert.deepEqual([...claimed].sort(), ["u1", "u2", "u3"]);
    return `claimed=${claimed.join(",")}`;
  });

  await runCase("reference_install", () => {
    const home = mkdtempSync(path.join(tmpdir(), "ac-bench-home-"));
    const stateDir = mkdtempSync(path.join(tmpdir(), "ac-bench-state-"));
    const installed = installSkill({ home, stateDir, instanceId: "bench", applyId: "b1" });
    assert.equal(installed.ok, true, JSON.stringify(installed));
    const refDir = path.join(path.dirname(installed.path), "reference");
    const srcDir = path.join(ROOT, "skill/agent-cluster/reference");
    for (const name of readdirSync(srcDir).filter((n) => n.endsWith(".md"))) {
      const ref = path.join(refDir, name);
      assert.equal(existsSync(ref), true, `installed missing ${name}`);
      assert.equal(readFileSync(ref, "utf8"), readFileSync(path.join(srcDir, name), "utf8"), `installed ${name} differs`);
    }
    assert.match(readFileSync(path.join(refDir, "mapreduce.md"), "utf8"), /MapReduce 标准/);
    return "all references installed with skill";
  });


  await runCase("shape_agnostic_generic", () => {
    const skill = readFileSync(path.join(ROOT, "skill/agent-cluster/SKILL.md"), "utf8");
    const ref = readFileSync(path.join(ROOT, "skill/agent-cluster/reference/mapreduce.md"), "utf8");
    const lead = readFileSync(path.join(ROOT, "skill/manuals/lead.md"), "utf8");
    for (const [name, txt] of [["SKILL", skill], ["reference", ref], ["lead", lead]]) {
      assert.doesNotMatch(txt, /app-recall-results/, `${name} 不应写死项目专有路径`);
    }
    assert.match(ref, /构型矩阵/);
    assert.match(ref, /结构不变量/);
    assert.match(ref, /项目 skill/);
    for (const re of [/single/, /batch\(items\)/, /teamId/, /watch/, /gates/, /plan/]) assert.match(ref, re);
    const dup = constructTaskHints({ config: "batch", items: ["模块A", "模块A"], goal: "加载 skill：x" });
    assert.ok(dup.some((h) => h.code === "items_duplicate"));
    const now = "2026-12-27T13:00:00.000Z";
    const nowMs = Date.parse(now);
    const wsPath = mkdtempSync(path.join(tmpdir(), "ac-bench-generic-ws-"));
    const campaign = {
      id: "c-bench-generic", title: "bench", objective: "bench", status: "running", stage: "S2", workspaceId: "ws1",
      workspace: { id: "ws1", path: wsPath }, createdAt: now, updatedAt: now,
      nodes: ["u1", "u2", "u3"].map((id) => ({ id, kind: "unit", status: "pending" })),
      units: ["u1", "u2", "u3"].map((id) => ({ id, status: "pending" })),
      reports: [], policy: {}, supervisor: null,
    };
    const applied = applyWorkQueue(campaign, { items: ["模块A", "文件B", "路由簇C"], doneWhen: "各片产出可复核证据", now });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    const claimed = [];
    for (const id of ["teamA", "teamB", "teamC"]) {
      const r = workQueueNext(campaign, { owner: { kind: "team", id, sessionId: `s-${id}` }, ownerKey: `team:${id}`, teamId: id, sessionId: `s-${id}`, limit: 1, nowMs });
      assert.equal(r.ok, true, JSON.stringify(r));
      claimed.push(r.itemId);
    }
    assert.equal(new Set(claimed).size, 3);
    return "non-app labels + shape matrix ok";
  });


  await runCase("real_batch_roundtrip_and_no_noise", () => {
    const now = "2026-12-27T13:00:00.000Z";
    const wsPath = mkdtempSync(path.join(tmpdir(), "ac-bench-real-"));
    const batch = {
      id: "c-real-batch", title: "bench", objective: "bench", status: "running", stage: "S2", workspaceId: "ws1",
      workspace: { id: "ws1", path: wsPath }, createdAt: now, updatedAt: now,
      nodes: [{ id: "u1", kind: "unit", status: "pending" }, { id: "u2", kind: "unit", status: "pending" }],
      units: [{ id: "u1", status: "pending" }, { id: "u2", status: "pending" }],
      reports: [], policy: {}, supervisor: null, taskEntry: { config: "batch" },
    };
    assert.equal(applyWorkQueue(batch, { items: ["模块A", "文件B"], doneWhen: "各片证据", now }).ok, true);
    const engine = {
      teamRoster: { list: () => [] },
      store: {
        listCampaigns: () => [
          { id: "c-real-batch", status: "running", workspaceId: "ws1" },
          { id: "c-single", status: "running", workspaceId: "ws1" },
          { id: "c-watch", status: "running", workspaceId: "ws1" },
        ],
        getCampaign: (id) => (id === "c-real-batch" ? batch
          : id === "c-single" ? { id: "c-single", taskEntry: { config: "single" }, nodes: [{ state: "pending" }] }
            : { id: "c-watch", taskEntry: { config: "watch" }, nodes: [{ state: "pending" }] }),
      },
    };
    const text = buildMapReduceProgressLines(engine, new Set(["ws1"])).join("\n");
    assert.match(text, /c-real-batch（batch）：节点 .*分片条目 total=2/);
    assert.match(text, /工作池 c-real-batch：分片 total=2/);
    assert.match(text, /活动 claims=0/);
    assert.match(text, /c-single（single）/);
    assert.match(text, /c-watch（watch）/);
    // 单发 single/watch 场景：不应出现 reduce 时机行
    for (const [id, config] of [["c-single", "single"], ["c-watch", "watch"]]) {
      const one = {
        teamRoster: { list: () => [] },
        store: { listCampaigns: () => [{ id, status: "running", workspaceId: "ws1" }], getCampaign: () => ({ id, taskEntry: { config }, nodes: [{ state: "pending" }] }) },
      };
      const only = buildMapReduceProgressLines(one, new Set(["ws1"])).join("\n");
      assert.match(only, new RegExp(`${id}（${config}）`));
      assert.doesNotMatch(only, /reduce 时机/, `${config} 任务不应收到 reduce 提示噪声`);
    }
    // 真实 batch 的提示能成立（存在工作池时出现 reduce 时机）
    const batchOnly = {
      teamRoster: { list: () => [] },
      store: { listCampaigns: () => [{ id: "c-real-batch", status: "running", workspaceId: "ws1" }], getCampaign: () => batch },
    };
    assert.match(buildMapReduceProgressLines(batchOnly, new Set(["ws1"])).join("\n"), /reduce 时机/);
    return "real applyWorkQueue → batch label/total/states + no single/watch noise";
  });

  await runCase("duplicate_items_rejected_prepool", () => {
    const now = "2026-12-27T13:00:00.000Z";
    const wsPath = mkdtempSync(path.join(tmpdir(), "ac-bench-dup-"));
    const campaign = {
      id: "c-dup", title: "dup", objective: "dup", status: "running", stage: "S2", workspaceId: "ws1",
      workspace: { id: "ws1", path: wsPath }, createdAt: now, updatedAt: now,
      nodes: [{ id: "u1", kind: "unit", status: "pending" }, { id: "u2", kind: "unit", status: "pending" }],
      units: [{ id: "u1", status: "pending" }, { id: "u2", status: "pending" }],
      reports: [], policy: {}, supervisor: null,
    };
    const bad = applyWorkQueue(campaign, { items: ["模块A", "模块A"], doneWhen: "各片证据", now });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, "QUEUE_ITEM_DUPLICATE");
    assert.match(String(bad.error || ""), /重复/);
    return "duplicate items rejected before pool creation";
  });

  await runCase("reference_hygiene", () => {
    const dir = path.join(ROOT, "skill/agent-cluster/reference");
    const files = readdirSync(dir).filter((n) => n.endsWith(".md"));
    for (const name of files) {
      const txt = readFileSync(path.join(dir, name), "utf8");
      assert.doesNotMatch(txt, /app-recall-results/, `${name} 不应写死项目路径`);
      assert.doesNotMatch(txt, /scripts\/bench|lib\/index\.js|tests\//, `${name} 不应含内部仓库路径`);
      assert.doesNotMatch(txt, /20\d\d-\d\d/, `${name} 不应含日期`);
      assert.doesNotMatch(txt, /\/tmp\//, `${name} 不应含临时内部路径`);
      assert.doesNotMatch(txt, /\bcompaign\b|\bcampaign\b|\bduty\b|\bscorecard\b/, `${name} 不应含旧口径词汇`);
    }
    const full = readFileSync(path.join(dir, "full-manual.md"), "utf8");
    assert.doesNotMatch(full, /\\.\\.\/\\.\\.\/manuals/, "安装布局下 ../../manuals 不存在，不应保留失效链接");
    for (const name of files.filter((n) => n !== "full-manual.md")) {
      assert.ok(full.includes(name), `full-manual index 缺少 ${name}`);
    }
    for (const [name, terms] of [
      ["mapreduce.md", ["outputDir", "writeScope", "verified", "batch(items)", "teamId", "watch", "gates", "plan"]],
      ["agent-scheduling.md", ["人类委托人", "人日", "deadlineAt", "Agent"]],
      ["project-owner-ops.md", ["升级矩阵", "信封", "交接", "规则包"]],
    ]) {
      const ref = readFileSync(path.join(dir, name), "utf8");
      for (const term of terms) assert.ok(ref.includes(term), `${name} 缺 ${term}`);
    }
    const promptCraftDir = path.join(ROOT, "skill/prompt-craft/reference");
    for (const [name, terms] of [
      ["skill-steward.md", ["沉淀", "三层", "盲读", "适用边界", "真人授权"]],
      ["project-skill-authoring.md", ["知识边界", "bench", "reference", "盲读"]],
      ["prompt-hygiene-and-bench.md", ["卫生", "三层 bench", "反模式", "## 6. 盲测方法（共享）"]],
    ]) {
      const ref = readFileSync(path.join(promptCraftDir, name), "utf8");
      for (const term of terms) assert.ok(ref.includes(term), `prompt-craft ${name} 缺 ${term}`);
    }
    assert.doesNotMatch(readFileSync(path.join(dir, "mapreduce.md"), "utf8"), /只写本片 out/, "reference 不应再要求硬编码 out/ 目录");
    return "all references hygiene + index + install-layout links ok";
  });

  const passed = cases.filter((c) => c.ok).length;
  const score = Math.round((passed / cases.length) * 100);
  return { ok: passed === cases.length, score, passed, total: cases.length, cases };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runMapReduceBench();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`MapReduce bench: ${result.ok ? "PASS" : "FAIL"}  score=${result.score} (${result.passed}/${result.total})`);
    for (const c of result.cases) console.log(`${c.ok ? "✓" : "✗"} ${c.name}${c.ok ? ` — ${c.detail}` : ` — ${c.error}`}`);
  }
  process.exit(result.ok ? 0 : 1);
}
