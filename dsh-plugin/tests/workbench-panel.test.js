import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  buildPanelHash,
  parsePanelHash,
  panelRouteNext,
  workbenchView,
  WORK_STATE_LABELS,
} from "../web/panel-model.js";
import { buildWorkProjection } from "../lib/work-projection.js";
import { PanelServer } from "../lib/server.js";

describe("0044 S1 面板路由：项目工作台成为默认页，旧组织深链重定向", () => {
  test("projects 路由可构建/解析且默认路由常量可用", () => {
    assert.equal(buildPanelHash({ name: "projects" }), "#/projects");
    assert.deepEqual(parsePanelHash("#/projects"), { name: "projects" });
    // 旧 hash 仍可解析（深链兼容），但 reducer 会重定向，不会渲染旧页。
    assert.deepEqual(parsePanelHash("#/org"), { name: "org" });
    assert.equal(buildPanelHash({ name: "org" }), "#/org");
    assert.equal(buildPanelHash({ name: "decisions" }), "#/decisions");
    assert.equal(buildPanelHash({ name: "resources", sec: "diagnostics" }), "#/resources/diagnostics");
    assert.equal(buildPanelHash({ name: "values" }), "#/values");
  });

  test("panelRouteNext：项目页直接渲染，旧组织首页/负责人/群深链重定向到 #/projects", () => {
    const rendered = panelRouteNext({ hash: "#/projects", stateStatus: "pending" });
    assert.equal(rendered.action, "render");
    assert.equal(rendered.route.name, "projects");

    for (const hash of ["#/org", "#/org/c/c1234567890abc", "#/org/g1234567890abc", "#/org/garbage", "#/org/<script>"]) {
      const res = panelRouteNext({ hash, stateStatus: "ok" });
      assert.equal(res.action, "fallback", hash);
      assert.equal(res.normalizeTo, "#/projects", hash);
      assert.ok(res.notice, hash);
    }
    // 待决策/资源/价值观不受影响（资源诊断与项目内价值观视图仍可达）。
    assert.equal(panelRouteNext({ hash: "#/decisions", stateStatus: "pending" }).action, "render");
    assert.equal(panelRouteNext({ hash: "#/resources", stateStatus: "pending" }).action, "render");
    assert.equal(panelRouteNext({ hash: "#/values", stateStatus: "pending" }).action, "render");
    // 无效任务键回到项目页而不是旧组织首页。
    const missingTask = panelRouteNext({ hash: "#/task/t1234567890abc", stateStatus: "ok", view: { projectOwners: [] }, campaigns: [] });
    assert.equal(missingTask.action, "fallback");
    assert.equal(missingTask.normalizeTo, "#/projects");
  });
});

describe("0044 S1 workbenchView：/api/state.workbench 的展示归一", () => {
  test("旧服务端无投影时 available=false，不伪造 0 业务结论", () => {
    const view = workbenchView({ campaigns: [], projectOwners: {} });
    assert.equal(view.available, false);
    assert.deepEqual(view.projects, []);
    assert.deepEqual(view.workCards, []);
    assert.equal(view.counts, null);
    assert.equal(workbenchView(null).available, false);
  });

  test("完整投影：状态计数、指标<=3、负责人/团队/证据/缺口保持", () => {
    const projection = buildWorkProjection({
      campaigns: [{
        id: "c-1", status: "completed", objective: "交付基线", workspaceId: "ws-1",
        acceptance: { verdict: "passed", verificationMode: "lead-self", independent: false },
        updatedAt: "2026-12-22T05:00:00.000Z",
      }],
      teams: [{
        id: "team-1", workspaceId: "ws-1", name: "业务组", charter: "负责交付", status: "active", maxWorkers: 3,
        leader: { sessionId: "s-leader", name: "组长" }, sponsorSessionId: "s-projectOwner", updatedAt: "2026-12-22T05:00:00.000Z",
        assignments: [{
          id: "a-1", state: "running", startedAt: "2026-12-22T05:00:00.000Z", endedAt: null,
          summary: null, stopReason: null, goal: "取样", doneWhen: "样本可回读",
        }],
      }],
      teamReports: [{ id: "tr-1", seq: 1, at: "2026-12-22T05:30:00.000Z", teamId: "team-1", assignmentId: "a-1", kind: "progress", text: "进展" }],
      metrics: [1, 2, 3, 4].map((n) => ({ workspaceId: "ws-1", key: `k${n}`, label: `指标${n}`, value: n, unit: "项", asOf: "2026-12-22T05:00:00.000Z", evidence: `work/${n}.md` })),
      projectOwners: { workspaces: [{ workspaceId: "ws-1", primary: { sessionId: "s-projectOwner", name: "负责人甲", state: "active", objective: "业务目标" } }] },
      workspaces: [{ id: "ws-1", title: "项目一", path: "/proj/1" }],
      legacyTasks: [{ id: "old-1", title: "旧任务", status: "cancelled", workspaceId: "ws-1" }],
      now: "2026-12-22T06:00:00.000Z",
    });
    // 通过 /api/state 外层形态归一。
    const view = workbenchView({ ok: true, campaigns: [], workbench: projection });
    assert.equal(view.available, true);
    assert.equal(view.generatedAt, "2026-12-22T06:00:00.000Z");
    assert.equal(view.projects.length, 1);
    const project = view.projects[0];
    assert.equal(project.name, "项目一");
    assert.equal(project.goal, "业务目标");
    assert.equal(project.owner.id, "s-projectOwner");
    assert.equal(project.outcomeMetrics.length, 3, "对外最多 3 项业务指标");
    assert.deepEqual(project.outcomeMetrics.map((m) => m.key), ["k1", "k2", "k3"]);
    assert.equal(project.teams.length, 1);
    assert.equal(project.teams[0].name, "业务组");
    assert.equal(project.teams[0].leaderName, "组长");
    assert.equal(project.teams[0].maxWorkers, 3);
    assert.ok(project.latestEvidence.some((ev) => ev.ref === "team-report:tr-1"));

    assert.equal(view.workCards.length, 3);
    const campaignCard = view.workCards.find((card) => card.source === "campaign");
    assert.equal(campaignCard.state, "delivered");
    assert.equal(campaignCard.legacyState, "completed");
    assert.equal(campaignCard.stateLabel, WORK_STATE_LABELS.delivered);
    assert.equal(campaignCard.sessionId, "s-projectOwner", "工作台保留真实项目负责人 sessionId");
    assert.equal("config" in campaignCard, false);
    assert.equal("configSource" in campaignCard, false);
    assert.equal("mode" in campaignCard, false);
    assert.equal("planRevision" in campaignCard, false);
    const teamCard = view.workCards.find((card) => card.source === "team_assignment");
    assert.equal(teamCard.state, "running");
    assert.equal(teamCard.sessionId, "s-leader", "running assignment 保留真实 Leader 会话用于打开原生会话");
    assert.equal(teamCard.owner.kind, "team");
    assert.equal(teamCard.claimId, null, "旧 assignment 没有持久 claim 字段，不拿 assignment.id 冒充 claimId");
    assert.ok(teamCard.gaps.some((gap) => gap.includes("边界")));
    assert.equal(teamCard.nextAction.owner, "agent");
    assert.equal(teamCard.nextAction.entry.tool, "cluster_team");
    assert.equal(teamCard.nextAction.entry.args.action, "list");
    assert.equal(teamCard.nextAction.entry.args.teamId, "team-1");

    assert.equal(view.counts.total, 3);
    assert.equal(view.counts.byState.delivered, 1);
    assert.equal(view.counts.byState.running, 1);
    assert.equal(view.counts.byState.stopped, 1);
    assert.equal(view.counts.byState.accepted, 0);
    assert.equal(view.counts.projects, 1);
    assert.equal(view.counts.teams, 1);

    // 直接传投影本体也接受。
    const direct = workbenchView(projection);
    assert.equal(direct.available, true);
    assert.equal(direct.projects.length, 1);
  });

  test("过渡字段不进入展示模型；真实 session 保留；项目 seed 的业务字段经展示归一保真", () => {
    const projection = buildWorkProjection({
      campaigns: [
        {
          id: "c-plan", status: "running", objective: "按规划推进", workspaceId: "ws-1",
          supervisor: { sessionId: "s-super" },
          plan: { planId: "plan-7", revision: 2 },
          claimableUntil: "2026-12-23T00:00:00.000Z",
          eligibleTeamIds: ["team-1"], dependsOn: ["item-0"], claimable: true,
          unclaimableReasons: ["等待依赖"],
          taskEntry: { config: "batch", mode: "gated" },
          updatedAt: "2026-12-22T05:00:00.000Z",
        },
        { id: "c-bare", status: "running", objective: "缺规划事实", workspaceId: "ws-1", updatedAt: "2026-12-22T05:00:00.000Z" },
      ],
      workspaces: [{ id: "ws-1", title: "项目一", path: "/proj/1" }],
      now: "2026-12-22T06:00:00.000Z",
    });
    const view = workbenchView({ ok: true, workbench: projection });
    const plan = view.workCards.find((card) => card.taskId === "c-plan");
    assert.equal(plan.sessionId, "s-super", "真实负责人会话保留用于打开原生会话");
    for (const key of ["planId", "planRevision", "claimableUntil", "eligibleTeamIds", "dependsOn", "claimable", "unclaimableReasons", "config", "mode", "configSource", "modeSource", "priority", "leaseUntil", "attempt", "outputDir"]) {
      assert.equal(key in plan, false, `展示模型不应保留过渡字段 ${key}`);
    }
    const bare = view.workCards.find((card) => card.taskId === "c-bare");
    assert.equal("sessionId" in bare, false, "缺事实时不伪造 sessionId");

    const seeded = buildWorkProjection({
      campaigns: [{ id: "c-seed", status: "running", objective: "种子项目工作", workspaceId: "ws-seed", updatedAt: "2026-12-22T05:00:00.000Z" }],
      workspaces: [{ id: "ws-seed", title: "种子项目", path: "/proj/seed" }],
      projects: [{
        workspaceId: "ws-seed", name: "种子项目", goal: "业务目标",
        northStar: { key: "north", label: "样本验证数", value: 0, unit: "个", asOf: "2026-12-22T05:00:00.000Z", evidence: "work/north.md" },
        outcomeMetrics: [1, 2, 3, 4].map((value) => ({ key: `m${value}`, label: `关键指标${value}`, value })),
        funnel: { title: "验证漏斗", stages: [{ label: "候选", value: 12 }, { label: "确认", value: 0 }, { label: "未记录" }] },
        finalResult: {
          goalReached: true, evidence: ["work/final.md"], residualRisks: ["样本仍少"],
          nextAction: { owner: "agent", verb: "next", text: "继续扩大样本" },
        },
        reports: [{ id: "cr-seed", kind: "progress", text: "项目报告正文", at: "2026-12-22T05:00:00.000Z", source: "report" }],
      }],
      now: "2026-12-22T06:00:00.000Z",
    });
    const seededView = workbenchView({ ok: true, workbench: seeded }).projects[0];
    assert.equal(seededView.northStar.label, "样本验证数");
    assert.equal(seededView.northStar.value, 0, "真实 0 保留");
    assert.equal(seededView.outcomeMetrics.length, 3);
    assert.deepEqual(seededView.funnel.stages.map((stage) => stage.value), [12, 0, null]);
    assert.equal(seededView.finalResult.goalReached, true);
    assert.equal(seededView.finalResult.evidence[0].ref, "work/final.md");
    assert.deepEqual(seededView.finalResult.residualRisks, ["样本仍少"]);
    assert.equal(seededView.finalResult.nextAction.text, "继续扩大样本");
    assert.equal(seededView.allWork.length, 1);
    assert.equal(seededView.activeWork.length, 1);
    assert.ok(seededView.allWork[0].taskId === "c-seed");
    assert.equal(seededView.reports.length, 1, "报告正文经展示归一并保留");
    assert.equal(seededView.reports[0].text, "项目报告正文");
    assert.equal(seededView.reports[0].source, "report");
  });

  test("面板/API 计数：独立复核过的 delivered/working 小项计 verified，不制造真人签收；真实签收才 accepted", () => {
    const acceptance = { verdict: "passed", verificationMode: "independent", independent: true };
    const projection = buildWorkProjection({
      campaigns: [
        { id: "c-qa-working", status: "completed", objective: "复核已过、签收未成", workspaceId: "ws-1", acceptance, delivery: { state: "working" }, updatedAt: "2026-12-22T05:00:00.000Z" },
        { id: "c-signed", status: "completed", objective: "真人已签收", workspaceId: "ws-1", acceptance, delivery: { state: "accepted", acceptedBy: "human", acceptedAt: "2026-12-22T05:10:00.000Z" }, updatedAt: "2026-12-22T05:10:00.000Z" },
      ],
      workspaces: [{ id: "ws-1", title: "试点项目", path: "/proj/1" }],
      now: "2026-12-22T06:00:00.000Z",
    });
    const view = workbenchView({ ok: true, workbench: projection });
    assert.equal(view.counts.total, 2);
    assert.equal(view.counts.byState.verified, 1, "独立复核通过即 verified 收口，不等待真人 sign-off");
    assert.equal(view.counts.byState.accepted, 1, "只有真实 delivery.acceptedBy 才计 accepted");
    assert.equal(view.counts.byState.delivered, 0);
    assert.equal(view.projects[0].counts.byState.accepted, 1);

    const pending = view.workCards.find((card) => card.taskId === "c-qa-working");
    assert.equal(pending.state, "verified");
    assert.equal(pending.stateLabel, WORK_STATE_LABELS.verified);
    assert.equal(WORK_STATE_LABELS.verified, "已独立复核");
    assert.notEqual(pending.stateLabel, WORK_STATE_LABELS.accepted);
    assert.equal(pending.nextAction.owner, "none");
    assert.equal(pending.nextAction.verb, "done");
    assert.equal(pending.humanDecisions.length, 0);
    assert.equal(pending.humanDecisions.some((item) => item.text.includes("等待真人")), false);

    const accepted = view.workCards.find((card) => card.taskId === "c-signed");
    assert.equal(accepted.state, "accepted");
    assert.equal(accepted.stateLabel, WORK_STATE_LABELS.accepted);
    assert.equal(accepted.acceptedBy, "human");
    assert.equal(accepted.acceptedAt, "2026-12-22T05:10:00.000Z");
    assert.equal(accepted.nextAction.owner, "agent");
    assert.equal(accepted.nextAction.verb, "closeout");
    assert.equal(view.projects[0].finalResult.acceptedBy, "human");
    assert.equal(view.projects[0].finalResult.goalReached, null, "UI 不把结果卡当作目标已达成");
    assert.equal(view.projects[0].humanDecisions.length, 0);
  });
});

describe("0044 S1 服务端 workbenchView：团队名册 + 业务指标钩子接入", () => {
  test("server.workbenchView 从 engine.teamRoster.list() 与 engine.workMetrics() 汇总，旧/坏输入不抛错", () => {
    const calls = [];
    const fake = {
      engine: {
        teamRoster: { list: () => [{ id: "t-1", workspaceId: "w-1", name: "实队", status: "active", leader: { sessionId: "s-l", name: "组长" }, sponsorSessionId: "s-c", assignments: [{ id: "a-1", state: "running", goal: "取样", doneWhen: "可回读" }] }] },
        workMetrics: () => {
          calls.push("metrics");
          return [
            { workspaceId: "w-1", key: "a", label: "指标A", value: 1, unit: "项", asOf: "2026-12-22T05:00:00.000Z", evidence: "work/a.md" },
            { workspaceId: "w-1", key: "b", label: "指标B", value: 2, unit: "项", asOf: "2026-12-22T05:00:00.000Z", evidence: "work/b.md" },
            { workspaceId: "w-1", key: "c", label: "指标C", value: 3, unit: "项", asOf: "2026-12-22T05:00:00.000Z", evidence: "work/c.md" },
            { workspaceId: "w-1", key: "d", label: "指标D", value: 4, unit: "项", asOf: "2026-12-22T05:00:00.000Z", evidence: "work/d.md" }
          ];
        }
      },
      config: { stateDir: "/tmp/dsh-workbench-test-no-journal" },
      logger: () => {},
      nowMs: () => Date.parse("2026-12-22T06:00:00.000Z"),
    };
    const wb = PanelServer.prototype.workbenchView.call(fake, {
      campaigns: [{ id: "c-1", status: "completed", objective: "交付样本", workspaceId: "w-1" }],
      projectOwners: { workspaces: [{ workspaceId: "w-1", primary: { sessionId: "s-c", name: "负责人", state: "active", objective: "业务目标" } }] },
      workspaces: [{ id: "w-1", title: "项目一", path: "/proj/1" }],
      now: fake.nowMs(),
    });
    assert.equal(wb.version, 1);
    assert.equal(wb.counts.total, 2, "1 campaign + 1 assignment");
    assert.equal(wb.counts.teams, 1);
    assert.equal(wb.counts.projects, 1);
    assert.equal(wb.projects[0].goal, "业务目标");
    assert.equal(wb.projects[0].outcomeMetrics.length, 3, "服务端硬约束最多 3 项指标");
    assert.equal(wb.sources.metrics, 4);
    assert.equal(calls.length, 1, "每次 state 只调用一次 metrics 钩子");
    assert.ok(wb.workCards.some((card) => card.source === "team_assignment" && card.state === "running"));
    assert.ok(wb.workCards.some((card) => card.source === "campaign" && card.state === "delivered"));

    // 旧 engine 没有任何团队/指标钩子：仍返回可用投影（空集合），不抛错。
    const bare = PanelServer.prototype.workbenchView.call({ engine: {}, config: {}, logger: () => {}, nowMs: () => Date.parse("2026-12-22T06:00:00.000Z") }, {});
    assert.equal(bare.counts.total, 0);
    assert.deepEqual(bare.projects, []);
    assert.equal(bare.counts.projects, 0);

    // metrics 钩子抛错时只丢指标，不拖垮工作台。
    const throwing = { ...fake, engine: { ...fake.engine, workMetrics: () => { throw new Error("boom"); } } };
    const safe = PanelServer.prototype.workbenchView.call(throwing, { campaigns: [{ id: "c-1", status: "running", objective: "x" }] });
    assert.equal(safe.counts.total, 2, "campaign + assignment 仍在；仅指标被丢弃");
    assert.ok(safe.workCards.some((card) => card.source === "campaign" && card.state === "running"));
    assert.equal(safe.projects[0].outcomeMetrics.length, 0);
  });

  test("server.workbenchView 接受 workMetrics() 返回 {metrics, projects}：项目业务种子与指标同时保留", () => {
    let calls = 0;
    const fake = {
      engine: {
        workMetrics: () => {
          calls += 1;
          return {
            metrics: [{ workspaceId: "w-2", key: "k1", label: "来自 metrics 的指标", value: 5, unit: "份", asOf: "2026-12-22T05:00:00.000Z", evidence: "work/k1.md" }],
            projects: [{
              workspaceId: "w-2", name: "种子项目", goal: "交付样本", doneWhen: "独立复核 20 份",
              northStar: { key: "confirmed", label: "样本验证数", value: 0, unit: "个", asOf: "2026-12-22T05:30:00.000Z", evidence: "work/confirmed.md" },
              outcomeMetrics: [
                { key: "a", label: "指标A", value: 1, evidence: "work/a.md" },
                { key: "b", label: "指标B", value: 2, evidence: "work/b.md" },
                { key: "c", label: "指标C", value: 3, evidence: "work/c.md" },
                { key: "d", label: "第四项应被截掉", value: 4, evidence: "work/d.md" },
              ],
              funnel: { title: "验证漏斗", asOf: "2026-12-22T05:30:00.000Z", stages: [{ label: "候选", value: 12 }, { label: "confirmed", value: 0 }] },
              finalResult: { goalReached: false, summary: "阶段目标尚未达成", evidence: ["work/final.md"], residualRisks: ["样本仍少"], nextAction: { owner: "agent", verb: "next", text: "继续扩大样本" } },
              reports: [{ id: "rp-1", kind: "progress", text: "服务端项目种子报告", at: "2026-12-22T05:20:00.000Z", source: "report" }],
            }],
          };
        },
      },
      config: { stateDir: "/tmp/dsh-workbench-test-no-journal" },
      logger: () => {},
      nowMs: () => Date.parse("2026-12-22T06:00:00.000Z"),
    };
    const wb = PanelServer.prototype.workbenchView.call(fake, { now: fake.nowMs() });
    assert.equal(calls, 1, "workMetrics 钩子只调用一次");
    assert.equal(wb.counts.projects, 1);
    const project = wb.projects[0];
    assert.equal(project.goal, "交付样本", "seed 项目目标不丢失、不被 campaign 目标取代");
    assert.equal(project.northStar.value, 0, "北极星真实 0 必须保留");
    assert.equal(project.northStar.asOf, "2026-12-22T05:30:00.000Z");
    assert.equal(project.outcomeMetrics.length, 3, "seed 业务指标也硬约束最多 3 项");
    assert.equal(project.outcomeMetrics.some((metric) => metric.key === "d"), false);
    assert.equal(project.funnel.stages.length, 2);
    assert.equal(project.funnel.stages[1].value, 0);
    assert.equal(project.finalResult.goalReached, false);
    assert.equal(project.finalResult.residualRisks[0], "样本仍少");
    assert.equal(project.reports.length, 1);
    assert.equal(project.reports[0].text, "服务端项目种子报告");
    assert.equal(wb.sources.metrics, 1, "metrics 计数仍来自旧 metrics 数组");
  });
});

describe("0044 S1 项目容量投影：projectCapacity 白名单归一与旧 payload 兼容", () => {
  const projection = (projectCapacity) => {
    const project = { id: "project:ws-a", workspaceId: "ws-a", name: "项目甲" };
    if (projectCapacity !== undefined) project.projectCapacity = projectCapacity;
    return { ok: true, workbench: { projects: [project], workCards: [], counts: { total: 0 } } };
  };

  test("合法 projectCapacity 白名单保留（含 workspaceId/editable/中文消息），未知字段被丢弃", () => {
    const view = workbenchView(projection({
      workspaceId: " ws-a ",
      limit: 3, defaultLimit: 5, configured: true,
      active: 2, draining: 1, counted: 3, remaining: 0,
      overCapacity: true, status: "over_capacity", readOnly: false, editable: true,
      updatedAt: "2026-12-22T20:00:00.000Z", updatedBy: "人类:验收",
      message: "超过当前并行度上限，新增常驻团队暂停",
      token: "must-not-leak", nested: { evil: true },
    }));
    const project = view.projects[0];
    assert.deepEqual(project.projectCapacity, {
      workspaceId: "ws-a",
      limit: 3,
      defaultLimit: 5,
      configured: true,
      active: 2,
      draining: 1,
      counted: 3,
      remaining: 0,
      overCapacity: true,
      status: "over_capacity",
      readOnly: false,
      editable: true,
      updatedAt: "2026-12-22T20:00:00.000Z",
      updatedBy: "人类:验收",
      message: "超过当前并行度上限，新增常驻团队暂停",
    });
  });

  test("缺失/非对象 → null；坏字段降级不抛错，状态未知记 unknown，默认值不伪造", () => {
    assert.equal(workbenchView(projection(undefined)).projects[0].projectCapacity, null);
    assert.equal(workbenchView(projection(null)).projects[0].projectCapacity, null);
    assert.equal(workbenchView(projection([])).projects[0].projectCapacity, null);
    const capacity = workbenchView(projection({
      workspaceId: 5,
      limit: "3", defaultLimit: 0,
      active: -1, draining: 1.5, counted: Number.NaN, remaining: "4",
      overCapacity: "yes", status: "evil", readOnly: 1, editable: 1,
      message: { evil: true },
    })).projects[0].projectCapacity;
    assert.equal(capacity.workspaceId, null);
    assert.equal(capacity.limit, null);
    assert.equal(capacity.defaultLimit, 5);
    assert.equal(capacity.configured, false);
    assert.equal(capacity.active, 0);
    assert.equal(capacity.draining, 0);
    assert.equal(capacity.counted, 0);
    assert.equal(capacity.remaining, null);
    assert.equal(capacity.overCapacity, false);
    assert.equal(capacity.status, "unknown");
    assert.equal(capacity.readOnly, false);
    assert.equal(capacity.editable, false);
    assert.equal(capacity.message, null);
  });
});

test("团队交办 closeout 仅白名单透传，不改状态判定；旧卡无 closeout 不新增字段", () => {
  const base = {
    taskId: "team:team-c", itemId: "a-c", source: "team_assignment", state: "running",
    goal: "报告后待收口", doneWhen: "收口", owner: { kind: "team", id: "team-c", name: "收口组" },
    boundary: { writeScope: [], maxTokens: null, maxWallMs: null, workerLimit: 1 },
    evidence: [], gaps: [], nextAction: { owner: "agent", verb: "monitor", text: "等待收口" },
  };
  const view = workbenchView({
    ok: true,
    workbench: {
      version: 1, projects: [], counts: {},
      workCards: [
        {
          ...base,
          rawBusinessField: "不得透传",
          closeout: {
            phase: "reported_waiting_closeout", reason: "final_report_received",
            rounds: 1, maxRounds: 8, waitStartedAt: "2026-12-22T05:00:00.000Z",
            waitDeadlineAt: "2026-12-22T05:10:00.000Z", reportId: "team-report-c",
            reportAt: "2026-12-22T05:04:00.000Z", reportEvidenceCount: 1,
            reportEvidence: [{ kind: "ref", ref: "a.md" }], error: "must-not-pass",
            receipt: {
              deliveryState: "failed", attempts: 2, retryable: true,
              lastAttemptAt: "2026-12-22T05:10:01.000Z", error: "no_agent", extra: "drop",
            },
            extra: "drop",
          },
        },
        {
          ...base, taskId: "team:team-old", itemId: "a-old", state: "running", goal: "旧卡",
          nextAction: { owner: "agent", verb: "inspect", text: "核对旧卡" },
        },
        {
          ...base, taskId: "team:team-bad", itemId: "a-bad", goal: "坏字段",
          closeout: {
            phase: "settled", rounds: "2", maxRounds: null, receipt: {
              deliveryState: "delivered", attempts: "3", retryable: 1, error: 7,
            },
          },
        },
      ],
    },
  });
  const [passed, old, malformed] = view.workCards;
  assert.equal("rawBusinessField" in passed, false, "归一层不得透传未知字段");
  assert.deepEqual(passed.closeout, {
    phase: "reported_waiting_closeout", reason: "final_report_received",
    rounds: 1, maxRounds: 8, waitStartedAt: "2026-12-22T05:00:00.000Z",
    waitDeadlineAt: "2026-12-22T05:10:00.000Z", reportId: "team-report-c",
    reportAt: "2026-12-22T05:04:00.000Z", reportEvidenceCount: 1,
    followUpSkippedReason: null, settledState: null, settledAt: null,
    receipt: {
      deliveryState: "failed", attempts: 2, retryable: true,
      lastAttemptAt: "2026-12-22T05:10:01.000Z", deliveredAt: null, error: "no_agent",
    },
  });
  assert.equal(passed.state, "running", "closeout 不参与状态判定");
  assert.equal("closeout" in old, false, "旧 payload 无 closeout 时保持原卡片结构");
  assert.equal(old.state, "running");
  assert.equal(malformed.state, "running");
  assert.equal(malformed.closeout.rounds, null);
  assert.equal(malformed.closeout.receipt.attempts, 0);
  assert.equal(malformed.closeout.receipt.retryable, false);
  assert.equal(malformed.closeout.receipt.error, null);
});

test("0045 workbenchView：首屏摘要项目卡沿用显式计数与 humanDecisions/teams，不用缺失数组误算 0", () => {
  const view = workbenchView({
    ok: true,
    workbench: {
      version: 1,
      generatedAt: "2026-12-22T06:10:00.000Z",
      counts: {
        total: 3, active: 2, byState: { running: 2, verified: 1 }, teams: 2, projects: 1, humanDecisions: 2,
      },
      sources: { campaigns: 2, teams: 1 },
      projects: [{
        id: "project:ws-1", workspaceId: "ws-1", workspacePath: "/proj/1", name: "试点项目甲",
        stage: "交付期", owner: { kind: "session", id: "s-po", name: "负责人甲", state: "active" },
        northStar: { key: "k", label: "北极星指标", value: 12, unit: "个", asOf: "2026-12-22T06:00:00.000Z" },
        counts: { total: 3, active: 2, byState: { running: 2, verified: 1 } },
        activeWorkCount: 2, allWorkCount: 3,
        humanDecisions: [{ kind: "human_decision", id: "hd-1", text: "选择投放策略", taskId: "task-a" }],
        teams: [{ id: "team-1", name: "交付组", status: "active", maxWorkers: 3, leaderName: "组长" }],
        summary: true,
      }],
    },
  });
  assert.equal(view.available, true);
  assert.equal(view.counts.projects, 1);
  assert.equal(view.counts.humanDecisions, 2);
  const project = view.projects[0];
  assert.equal(project.summary, true);
  assert.equal(project.activeWorkCount, 2, "必须使用服务端显式预算，不得因缺 activeWork 数组变 0");
  assert.equal(project.allWorkCount, 3);
  assert.deepEqual(project.activeWork, []);
  assert.deepEqual(project.allWork, []);
  assert.equal(project.humanDecisions.length, 1);
  assert.equal(project.teams.length, 1);
  assert.equal(project.teams[0].name, "交付组");
  assert.equal(project.owner.name, "负责人甲");
  assert.equal(project.northStar.label, "北极星指标");

  // 完整卡（无 summary）计数仍由数组推导，行为不变。
  const full = workbenchView({
    ok: true,
    workbench: {
      version: 1, counts: {}, projects: [{
        id: "project:ws-2", workspaceId: "ws-2", name: "完整项目", summary: false,
        activeWork: [{ taskId: "task:a", itemId: "a", source: "campaign", state: "running" }],
        allWork: [
          { taskId: "task:a", itemId: "a", source: "campaign", state: "running" },
          { taskId: "task:b", itemId: "b", source: "campaign", state: "verified" },
        ],
        humanDecisions: [], teams: [],
      }],
      workCards: [],
    },
  });
  assert.equal(full.projects[0].summary, false);
  assert.equal(full.projects[0].activeWorkCount, 1);
  assert.equal(full.projects[0].allWorkCount, 2);
});
