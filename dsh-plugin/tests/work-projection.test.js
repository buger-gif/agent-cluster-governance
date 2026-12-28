import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  WORK_PROJECTION_VERSION,
  WORKCARD_STATES,
  buildWorkProjection,
  mapCampaignWorkState,
  mapAssignmentWorkState,
  mapLegacyTaskState,
  excludeHiddenProjects,
  selectWorkCards,
  workCardView,
  normalizeWorkspaceIdentityKey,
  buildWorkspaceAliasMap,
  canonicalWorkspaceIdentity,
} from "../lib/work-projection.js";

const NOW = "2026-12-22T06:00:00.000Z";

function queueItem(id, state, extra = {}) {
  return { id, state, goal: `${id} 目标`, doneWhen: `${id} 完成标准`, kind: "map", owner: "any", ...extra };
}

function queueFixture() {
  return {
    id: "c-queue", status: "running", objective: "样本验证", workspaceId: "ws-1",
    workspace: { path: "/proj/1" }, createdAt: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-22T05:00:00.000Z",
    workQueue: {
      version: 1, planId: "plan-q", revision: 4,
      order: ["u-open", "u-run", "u-del", "u-ver", "u-block", "u-sup", "u-fake-accepted", "u-accepted"],
      items: {
        "u-open": queueItem("u-open", "open"),
        "u-run": queueItem("u-run", "running", { currentClaimId: "claim-run", attempt: 1 }),
        "u-del": queueItem("u-del", "delivered", {
          deliveredClaimId: "claim-del", deliveredAt: "2026-12-22T04:00:00.000Z",
          verification: { required: true, state: "running", nodeId: "queue_verify_u-del", dispatchId: "dispatch-1", attempt: 1, dispatchedAt: "2026-12-22T04:00:01.000Z" },
          result: { summary: "已交付摘要", evidence: ["work/deliver.md"], changedFiles: ["work/deliver.md"], ownerKey: "session:worker-del" },
        }),
        "u-ver": queueItem("u-ver", "verified", {
          kind: "reduce", deliveredClaimId: "claim-ver", deliveredAt: "2026-12-22T03:00:00.000Z",
          verifiedAt: "2026-12-22T03:10:00.000Z", verifiedBy: "verifier-1",
          result: { summary: "交付摘要", evidence: ["work/verify-deliver.md"], changedFiles: [] },
          verification: {
            state: "verified", evidence: [{ kind: "file", ref: "work/verify-report.md" }],
            summary: "独立复核通过", verifierSessionId: "verifier-1", independentFrom: "worker-ver", verifiedAt: "2026-12-22T03:10:00.000Z",
          },
        }),
        "u-block": queueItem("u-block", "blocked", {
          blockedClaimId: "claim-block", blockedAt: "2026-12-22T04:30:00.000Z",
          result: { summary: "缺授权", evidence: ["work/block.md"], ownerKey: "session:worker-block" },
        }),
        "u-sup": queueItem("u-sup", "verified", {
          kind: "supervise", verifiedAt: "2026-12-22T03:40:00.000Z", verifiedBy: "verifier-2",
          verification: { state: "verified", evidence: [{ kind: "log", ref: "work/sup.log" }], verifiedAt: "2026-12-22T03:40:00.000Z" },
        }),
        "u-fake-accepted": queueItem("u-fake-accepted", "accepted", { verifiedAt: "2026-12-22T02:40:00.000Z" }),
        "u-accepted": queueItem("u-accepted", "accepted", {
          acceptance: { acceptedBy: "human-reviewer", acceptedAt: "2026-12-22T05:05:00.000Z" },
          verifiedAt: "2026-12-22T02:50:00.000Z", verifiedBy: "verifier-3",
          verification: { state: "verified", evidence: [{ kind: "file", ref: "work/accept-report.md" }], verifiedAt: "2026-12-22T02:50:00.000Z" },
        }),
      },
      claims: {
        "claim-run": {
          id: "claim-run", state: "active", itemId: "u-run", attempt: 1,
          owner: { kind: "session", id: "worker-run", name: "执行者甲", state: "active" },
          leaseUntil: "2099-01-01T00:00:00.000Z", outputDir: "/proj/1/.cluster-work/c-queue/u-run/claim-run",
        },
      },
      boundary: { writeScope: ["out/"], maxTokens: 8000, maxWallMs: 60000, workerLimit: 0 },
      doneWhen: "全部项独立复核", updatedAt: "2026-12-22T05:20:00.000Z",
    },
  };
}

function queueProjection(extra = {}) {
  return buildWorkProjection({
    campaigns: [queueFixture()],
    workspaces: [{ id: "ws-1", title: "示例项目", path: "/proj/1" }],
    projectOwners: { workspaces: [{ workspaceId: "ws-1", primary: { sessionId: "s-project-owner", name: "负责人甲", state: "active", objective: "让样本验证闭环" } }] },
    projects: [{
      workspaceId: "ws-1", name: "示例项目", goal: "让样本验证闭环", doneWhen: "四层漏斗可核对",
      northStar: { key: "confirmed", label: "样本验证数", value: 12, unit: "个", asOf: "2026-12-22T05:00:00.000Z", evidence: "work/evidence.md" },
      outcomeMetrics: [
        { key: "candidate", label: "候选", value: 0, unit: "个" },
        { key: "confirmed", label: "confirmed", value: "4", evidence: "work/confirmed.md" },
        { key: "ignored", label: "第四指标", value: 9 },
      ],
      funnel: {
        title: "验证漏斗", asOf: "2026-12-22T05:00:00.000Z",
        stages: [
          { key: "candidate", label: "候选", value: 12 },
          { key: "probe_request", label: "probe_request", value: 7, evidence: "work/probe.md" },
          { key: "probe_outcome", label: "probe_outcome", value: 3 },
          { key: "confirmed", label: "confirmed", value: 0 },
        ],
      },
    }],
    now: NOW,
    ...extra,
  });
}

describe("0045 状态映射：verified 是独立复核完成，不是 accepted", () => {
  test("campaign：completed + 独立通过为 verified；真人签收才 accepted", () => {
    assert.equal(mapCampaignWorkState({ status: "running" }), "running");
    assert.equal(mapCampaignWorkState({ status: "completed" }), "delivered");
    assert.equal(mapCampaignWorkState({ status: "completed", acceptance: { verdict: "passed", independent: false } }), "delivered");
    assert.equal(mapCampaignWorkState({ status: "completed", acceptance: { verdict: "passed", independent: true } }), "verified");
    assert.equal(mapCampaignWorkState({ status: "completed", acceptance: { verdict: "passed", independent: true, verifyPending: true } }), "delivered");
    assert.equal(mapCampaignWorkState({
      status: "completed", acceptance: { verdict: "passed", independent: true },
      delivery: { state: "accepted", acceptedBy: "human", acceptedAt: "2026-12-22T05:10:00.000Z" },
    }), "accepted");
    assert.equal(mapCampaignWorkState({ status: "cancelled" }), "stopped");
    assert.equal(mapCampaignWorkState({ status: "failed" }), "blocked");
    assert.equal(mapCampaignWorkState({ status: "whatever" }), "open");
  });

  test("assignment 与旧任务：completed 只代表回合结束；旧 approved 不能算真人接受", () => {
    assert.equal(mapAssignmentWorkState({ state: "running" }), "running");
    assert.equal(mapAssignmentWorkState({ state: "completed" }), "closed");
    assert.equal(mapAssignmentWorkState({ state: "failed" }), "blocked");
    assert.equal(mapAssignmentWorkState({ state: "open" }), "open");
    assert.equal(mapLegacyTaskState({ status: "running" }), "running");
    assert.equal(mapLegacyTaskState({ status: "done" }), "delivered");
    assert.equal(mapLegacyTaskState({ status: "approved" }), "verified");
    assert.equal(mapLegacyTaskState({ status: "accepted" }), "verified");
    assert.equal(mapLegacyTaskState({ status: "accepted", acceptedBy: "human" }), "accepted");
    assert.equal(mapLegacyTaskState({ status: "cancelled" }), "stopped");
    assert.equal(mapLegacyTaskState({ status: "whatever" }), "open");
  });
});

describe("工作区身份归一：注册表路径精确匹配，不做前缀合并", () => {
  const WS_A = { id: "ws-uuid-a", path: "/Users/demo/Desktop/项目A", title: "审计项目" };
  const WS_B = { id: "ws-uuid-b", path: "/Users/demo/Desktop/项目B", title: "同名项目" };

  test("helper：只 trim/去尾斜杠；同名路径冲突不映射；无映射时保留规范化路径", () => {
    assert.equal(normalizeWorkspaceIdentityKey("  /Users/demo/项目/  "), "/Users/demo/项目");
    assert.equal(normalizeWorkspaceIdentityKey("/"), "/");
    assert.equal(normalizeWorkspaceIdentityKey("   "), null);
    assert.equal(normalizeWorkspaceIdentityKey(null), null);

    const aliases = buildWorkspaceAliasMap([
      { id: "ws-a", path: "/same/" },
      { id: "ws-a", path: "/same" },
      { id: "ws-b", path: "/conflict" },
      { id: "ws-c", path: "/conflict" },
      { id: "/path-as-id", path: "/path-as-id" },
    ]);
    assert.equal(aliases.get("/same"), "ws-a");
    assert.equal(aliases.has("/conflict"), false, "同一路径多个不同 id 视为冲突，不猜");
    assert.equal(aliases.has("/path-as-id"), false, "id 与 path 相同的记录不能自映射");
    assert.equal(canonicalWorkspaceIdentity("/same/", aliases), "ws-a");
    assert.equal(canonicalWorkspaceIdentity("/unregistered/", aliases), "/unregistered");
    assert.equal(canonicalWorkspaceIdentity("", aliases), null);
  });

  test("UUID + 路径 campaign/负责人/团队/指标/报告合为一张 UUID 卡，计数不丢不重", () => {
    const projection = buildWorkProjection({
      workspaces: [{ ...WS_A, path: `${WS_A.path}/` }],
      campaigns: [
        {
          id: "c-path", status: "running", objective: "路径活动",
          workspaceId: WS_A.path, workspace: { path: WS_A.path, id: WS_A.path },
          reports: [{ id: "r-c-path", text: "campaign 路径汇报", at: "2026-12-22T04:00:00.000Z" }],
        },
        { id: "c-uuid", status: "delivered", objective: "UUID 活动", workspaceId: WS_A.id, workspace: { path: WS_A.path, id: WS_A.id } },
      ],
      projectOwners: {
        workspaces: [
          {
            workspaceId: WS_A.path, workspacePath: WS_A.path,
            primary: { sessionId: "s-owner-a", name: "负责人甲", state: "active", objective: "项目目标 G" },
          },
          { workspaceId: "/Users/demo/Desktop/无关", primary: null, temps: [] },
        ],
      },
      teams: [{ id: "team-a", workspaceId: WS_A.path, workspacePath: WS_A.path, name: "审计常驻组", status: "active", assignments: [] }],
      metrics: [
        { workspaceId: WS_A.path, key: "m-path", label: "路径指标", value: 1 },
        { projectId: "project:ws-uuid-a", key: "m-uuid", label: "项目指标", value: 2 },
      ],
      teamReports: [
        { id: "r-team-path", teamId: "team-a", workspaceId: WS_A.path, text: "团队路径汇报", at: "2026-12-22T05:00:00.000Z" },
        { id: "r-team-fallback", teamId: "team-a", text: "团队归属回退汇报", at: "2026-12-22T05:30:00.000Z" },
      ],
      reports: [{ id: "r-project", projectId: "project:ws-uuid-a", text: "项目 id 汇报", at: "2026-12-22T05:40:00.000Z" }],
      now: NOW,
    });

    assert.deepEqual(projection.projects.map((project) => project.id), ["project:ws-uuid-a"]);
    const project = projection.projects[0];
    assert.equal(project.workspaceId, WS_A.id);
    assert.equal(project.workspacePath, WS_A.path);
    assert.equal(project.name, WS_A.title, "注册表标题不丢");
    assert.equal(project.goal, "项目目标 G");
    assert.equal(project.owner.id, "s-owner-a");
    assert.equal(project.owner.name, "负责人甲");
    assert.equal(project.teams.length, 1, "路径 team.workspaceId 归一到 UUID 卡");
    assert.equal(project.teams[0].id, "team-a");

    assert.equal(projection.workCards.length, 2);
    assert.deepEqual(projection.workCards.map((card) => card.taskId), ["c-path", "c-uuid"]);
    for (const card of projection.workCards) {
      assert.equal(card.workspaceId, WS_A.id);
      assert.equal(card.owner.id, "s-owner-a", "路径负责人键仍能回填到 UUID 工作区的任务卡");
    }
    assert.equal(projection.counts.total, 2);
    assert.equal(projection.counts.active, 2);
    assert.equal(projection.counts.projects, 1);
    assert.equal(projection.counts.teams, 1);
    assert.equal(project.counts.total, 2, "同项目任务计数相加，不重复");
    assert.deepEqual(project.allWork.map((card) => card.taskId), ["c-path", "c-uuid"]);

    const metricLabels = project.outcomeMetrics.map((metric) => metric.label).sort();
    assert.deepEqual(metricLabels, ["路径指标", "项目指标"], "路径 workspaceId 与 projectId 都能匹配 UUID 项目");
    const reportTexts = project.reports.map((report) => report.text).sort();
    assert.deepEqual(reportTexts, ["campaign 路径汇报", "团队归属回退汇报", "团队路径汇报", "项目 id 汇报"]);
  });

  test("无可见姓名的 primary 项目负责人保留角色标签，不把 sessionId 当显示名", () => {
    const projection = buildWorkProjection({
      workspaces: [WS_A],
      projectOwners: {
        workspaces: [{
          workspaceId: WS_A.path,
          workspacePath: WS_A.path,
          primary: { sessionId: "s-owner-no-name", state: "active" },
        }],
      },
      now: NOW,
    });
    assert.deepEqual(projection.projects.map((project) => project.id), ["project:ws-uuid-a"]);
    const project = projection.projects[0];
    assert.equal(project.owner.id, "s-owner-no-name", "owner id 仍按真实会话归属");
    assert.equal(project.owner.name, "项目负责人", "没有姓名时沿用职责标签，不暴露为显示名");
  });

  test("无负责人/团队时，UUID 与路径 campaign 仍合并为一张卡且任务不丢", () => {
    const projection = buildWorkProjection({
      workspaces: [WS_A],
      campaigns: [
        { id: "c-uuid", status: "running", objective: "UUID", workspaceId: WS_A.id },
        { id: "c-path", status: "open", objective: "路径", workspaceId: `${WS_A.path}/`, workspace: { path: `${WS_A.path}/` } },
      ],
      now: NOW,
    });
    assert.deepEqual(projection.projects.map((project) => project.id), ["project:ws-uuid-a"]);
    const project = projection.projects[0];
    assert.equal(project.workspaceId, WS_A.id);
    assert.equal(project.workspacePath, WS_A.path);
    assert.equal(project.name, WS_A.title);
    assert.equal(projection.workCards.length, 2);
    assert.equal(project.counts.total, 2);
    assert.equal(project.counts.byState.running, 1);
    assert.equal(project.counts.byState.open, 1);
  });

  test("父 UUID 不吞治理子目录；传 workspaces 时路径隐藏键只隐藏父 UUID 卡", () => {
    const parent = { id: "ws-parent", path: "/Users/demo/Desktop/sample-workspace", title: "示例工作区" };
    const childPath = `${parent.path}/child-project`;
    const siblingPath = `${parent.path}/其他子目录`;
    const projection = buildWorkProjection({
      workspaces: [parent],
      campaigns: [
        { id: "c-parent-path", status: "running", objective: "父路径", workspaceId: parent.path },
        { id: "c-parent-uuid", status: "running", objective: "父 UUID", workspaceId: parent.id },
        { id: "c-child", status: "running", objective: "治理子目录", workspaceId: childPath, workspace: { path: childPath, id: childPath } },
        { id: "c-sibling", status: "running", objective: "兄弟子目录", workspaceId: siblingPath },
      ],
      teams: [
        { id: "team-parent", workspaceId: parent.path, name: "父团队", status: "active", assignments: [] },
        { id: "team-child", workspaceId: childPath, name: "子团队", status: "active", assignments: [] },
      ],
      now: NOW,
    });
    assert.deepEqual(projection.projects.map((project) => project.id), [
      "project:ws-parent", `project:${childPath}`, `project:${siblingPath}`,
    ]);
    assert.equal(projection.projects[0].counts.total, 2);
    assert.equal(projection.projects[1].workspaceId, childPath, "治理子目录没有独立注册项，保留路径身份");
    assert.equal(projection.projects[1].counts.total, 1);

    const hiddenParentPath = { "project:/Users/demo/Desktop/sample-workspace": { hiddenAt: NOW } };
    const hideParent = excludeHiddenProjects(projection, hiddenParentPath, [parent]);
    assert.deepEqual(hideParent.projects.map((project) => project.id), [`project:${childPath}`, `project:${siblingPath}`]);
    assert.deepEqual(hideParent.workCards.map((card) => card.taskId), ["c-child", "c-sibling"]);
    assert.equal(hideParent.counts.total, 2);
    assert.equal(hideParent.counts.projects, 2);

    const hiddenBoth = {
      "project:ws-parent": { hiddenAt: NOW },
      "project:/Users/demo/Desktop/sample-workspace": { hiddenAt: NOW },
    };
    const hideBoth = excludeHiddenProjects(projection, hiddenBoth, [parent]);
    assert.deepEqual(hideBoth.projects.map((project) => project.id), [`project:${childPath}`, `project:${siblingPath}`]);
    assert.equal(hideBoth.counts.total, 2);
    assert.equal(hideBoth.counts.teams, 1, "同一父工作区两个隐藏键不能重复扣减团队数");
    assert.equal(hideBoth.projects.find((project) => project.workspaceId === childPath).teams.length, 1);

    // 不传 workspaces 时保持旧行为：路径隐藏键不会匹配 UUID 卡，也不做前缀匹配。
    const legacyBehavior = excludeHiddenProjects(projection, hiddenParentPath);
    assert.equal(legacyBehavior.projects.length, 3);
    assert.equal(legacyBehavior.counts.total, 4);
  });

  test("仅路径且无注册表映射：尾斜杠归一到同一卡，子路径不按前缀吞并", () => {
    const base = "/srv/team/shared";
    const child = `${base}/sub`;
    const projection = buildWorkProjection({
      campaigns: [
        { id: "c-a", status: "running", objective: "A", workspaceId: `${base}/` },
        { id: "c-b", status: "running", objective: "B", workspaceId: base },
        { id: "c-child", status: "running", objective: "子路径", workspaceId: child },
      ],
      now: NOW,
    });
    assert.deepEqual(projection.projects.map((project) => project.id), [`project:${base}`, `project:${child}`]);
    const baseProject = projection.projects[0];
    assert.equal(baseProject.workspaceId, base);
    assert.equal(baseProject.name, base, "无注册表路径工作区沿用路径身份，不按同名猜测");
    assert.equal(baseProject.counts.total, 2);
    assert.equal(projection.projects[1].workspaceId, child);
    assert.equal(projection.projects[1].counts.total, 1);
    assert.equal(projection.workCards.every((card) => card.workspaceId === base || card.workspaceId === child), true);
  });

  test("excludeHiddenProjects：第三参归一隐藏路径键，不传时保持逐字旧行为且不改入参", () => {
    const projection = buildWorkProjection({
      workspaces: [WS_A],
      campaigns: [
        { id: "c-reg", status: "running", objective: "注册工作区", workspaceId: WS_A.path },
        { id: "c-manual", status: "running", objective: "未注册工作区", workspaceId: WS_A.id },
      ],
      now: NOW,
    });
    assert.deepEqual(projection.projects.map((project) => project.id), ["project:ws-uuid-a"]);
    const snapshot = JSON.stringify(projection);
    const hidden = { "project:/Users/demo/Desktop/项目A": { hiddenAt: NOW } };
    const hiddenSnapshot = JSON.stringify(hidden);

    const legacy = excludeHiddenProjects(projection, hidden);
    assert.equal(legacy.projects.length, 1, "旧两参调用不认识路径别名");
    assert.equal(legacy.workCards.length, 2);
    assert.equal(legacy.counts.total, 2);

    const normalized = excludeHiddenProjects(projection, hidden, [WS_A]);
    assert.equal(normalized.projects.length, 0);
    assert.equal(normalized.workCards.length, 0);
    assert.equal(normalized.counts.total, 0);
    assert.equal(normalized.counts.projects, 0);

    const normalizedByMap = excludeHiddenProjects(projection, hidden, buildWorkspaceAliasMap([WS_A]));
    assert.equal(normalizedByMap.projects.length, 0);
    assert.equal(normalizedByMap.workCards.length, 0);

    assert.equal(JSON.stringify(projection), snapshot, "只读投影不得改写入参");
    assert.equal(JSON.stringify(hidden), hiddenSnapshot, "隐藏表不得被改写");
  });

  test("同名但不同规范工作区仍是两张卡，禁止按名称合并", () => {
    const projection = buildWorkProjection({
      workspaces: [WS_A, WS_B],
      projects: [
        { workspaceId: WS_A.path, name: "同名项目" },
        { workspaceId: WS_B.path, name: "同名项目" },
      ],
      campaigns: [
        { id: "c-a", status: "running", objective: "A", workspaceId: WS_A.path },
        { id: "c-b", status: "running", objective: "B", workspaceId: WS_B.id },
      ],
      now: NOW,
    });
    assert.deepEqual(projection.projects.map((project) => project.id), ["project:ws-uuid-a", "project:ws-uuid-b"]);
    assert.deepEqual(projection.projects.map((project) => project.name), ["同名项目", "同名项目"]);
    assert.equal(new Set(projection.projects.map((project) => project.workspaceId)).size, 2);
    assert.equal(projection.projects[0].counts.total, 1);
    assert.equal(projection.projects[1].counts.total, 1);
    assert.equal(projection.counts.projects, 2);
  });
});

describe("项目卡片 UI 隐藏：excludeHiddenProjects 过滤并重算计数", () => {
  function fixture() {
    return buildWorkProjection({
      campaigns: [
        { id: "c-a", status: "running", objective: "A", workspaceId: "ws-a" },
        { id: "c-b", status: "delivered", objective: "B", workspaceId: "ws-b" },
        { id: "c-c", status: "completed", objective: "C" },
      ],
      now: NOW,
    });
  }

  test("隐藏 project:ws-a：项目/workCards 过滤、counts 重算、原对象与入参不变", () => {
    const projection = fixture();
    const snapshot = JSON.stringify(projection);
    assert.deepEqual(projection.projects.map((p) => p.id), ["project:ws-a", "project:ws-b", "project:unassigned"]);
    const out = excludeHiddenProjects(projection, { "project:ws-a": { hiddenAt: NOW } });
    assert.deepEqual(out.projects.map((p) => p.id), ["project:ws-b", "project:unassigned"]);
    assert.deepEqual(out.workCards.map((c) => c.taskId), ["c-b", "c-c"]);
    assert.deepEqual(out.tasks.map((c) => c.taskId), ["c-b", "c-c"]);
    assert.equal(out.counts.total, 2);
    assert.equal(out.counts.active, 2);
    assert.equal(out.counts.projects, 2);
    assert.equal(out.counts.byState.running, 0);
    assert.equal(out.counts.byState.delivered, 2);
    assert.equal(out.counts.bySource.campaign, 2);
    assert.equal(out.counts.bySource.team_assignment, 0);
    assert.equal(out.counts.bySource.legacy_task, 0);
    assert.equal(out.counts.teams, 0);
    assert.equal(out.counts.humanDecisions, 0);
    assert.equal(out.counts.total, Object.values(out.counts.byState).reduce((a, b) => a + b, 0));
    assert.notEqual(out.counts, projection.counts);
    assert.notEqual(out.projects, projection.projects);
    assert.notEqual(out.workCards, projection.workCards);
    assert.equal(JSON.stringify(projection), snapshot, "只读投影不得改写入参");
    assert.equal(projection.projects.length, 3);
    assert.equal(projection.counts.total, 3);
  });

  test("空表返回原引用；无匹配 id 只返回同值投影；unassigned 也可隐藏", () => {
    const projection = fixture();
    assert.equal(excludeHiddenProjects(projection, {}), projection);
    assert.equal(excludeHiddenProjects(projection, null), projection);
    assert.equal(excludeHiddenProjects(null, { "project:ws-a": {} }), null);
    assert.equal(excludeHiddenProjects({}, { "project:ws-a": {} }).projects, undefined);
    const noMatch = excludeHiddenProjects(projection, { "project:ws-unknown": {}, "bad": {}, "project:": {} });
    assert.equal(noMatch.counts.total, projection.counts.total);
    assert.equal(noMatch.counts.projects, projection.counts.projects);
    assert.deepEqual(noMatch.projects.map((p) => p.id), projection.projects.map((p) => p.id));
    const noUnassigned = excludeHiddenProjects(projection, { "project:unassigned": {} });
    assert.deepEqual(noUnassigned.workCards.map((c) => c.taskId), ["c-a", "c-b"]);
    assert.deepEqual(noUnassigned.projects.map((p) => p.id), ["project:ws-a", "project:ws-b"]);
    assert.equal(noUnassigned.counts.total, 2);
    assert.equal(noUnassigned.counts.projects, 2);
    assert.equal(noUnassigned.counts.byState.delivered, 1);
  });
});

describe("0045 原生工作池逐项 WorkCard 投影", () => {
  test("多 item 同 taskId 各自成卡；状态、计数与 allWork 一致且不改入参", () => {
    const fixture = queueFixture();
    const snapshot = JSON.stringify(fixture);
    const projection = buildWorkProjection({ campaigns: [fixture], now: NOW });
    assert.equal(JSON.stringify(fixture), snapshot, "只读投影不得改写入参");
    assert.equal(projection.version, WORK_PROJECTION_VERSION);
    assert.equal(projection.workCards.length, 8, "不能按 campaign taskId 只留一张聚合卡");
    assert.equal(projection.tasks, projection.workCards);

    const byItem = new Map(projection.workCards.map((card) => [card.itemId, card]));
    assert.equal(byItem.get("u-open").state, "open");
    assert.equal(byItem.get("u-run").state, "running");
    assert.equal(byItem.get("u-del").state, "delivered");
    assert.equal(byItem.get("u-ver").state, "verified");
    assert.equal(byItem.get("u-block").state, "blocked");
    assert.equal(byItem.get("u-sup").state, "verified");
    assert.equal(byItem.get("u-sup").kind, "supervise");
    assert.equal(byItem.get("u-fake-accepted").state, "verified", "载体 accepted 缺真实签收不能记为 accepted");
    assert.ok(byItem.get("u-fake-accepted").gaps.some((gap) => gap.includes("缺真人接受回执")));
    assert.equal(byItem.get("u-accepted").state, "accepted");
    assert.equal(byItem.get("u-accepted").acceptedBy, "human-reviewer");
    assert.equal(byItem.get("u-accepted").acceptedAt, "2026-12-22T05:05:00.000Z");

    assert.deepEqual(projection.counts.byState, { open: 1, running: 1, delivered: 1, verified: 3, accepted: 1, closed: 0, blocked: 1, released: 0, stopped: 0 });
    assert.equal(projection.counts.total, 8);
    assert.equal(projection.counts.active, 4, "仅 open/running/delivered/blocked 活跃");
    assert.equal(projection.counts.humanDecisions, 0);
    const project = projection.projects[0];
    assert.equal(project.counts.total, 8);
    assert.equal(project.counts.active, 4);
    assert.equal(project.allWork.length, 8, "allWork 含全部终态项");
    assert.equal(project.activeWork.length, 4, "activeWork 不含 verified/accepted");
    assert.deepEqual(project.allWork.map((card) => card.itemId), ["u-open", "u-run", "u-del", "u-ver", "u-block", "u-sup", "u-fake-accepted", "u-accepted"]);
    assert.equal(project.humanDecisions.length, 0);
    assert.notEqual(project.nextAction.owner, "human");
    assert.equal(selectWorkCards(projection).length, 4, "默认选择过滤 verified/accepted/终态");
    assert.equal(selectWorkCards(projection, { includeTerminal: true }).length, 8);
    assert.equal(workCardView(projection, { taskId: "c-queue", itemId: "u-ver" }).unique, true);
    assert.equal(workCardView(projection, { taskId: "c-queue", itemId: "u-ver" }).card.state, "verified");
    for (const card of projection.workCards) {
      assert.ok(WORKCARD_STATES.includes(card.state));
      assert.ok(card.taskId === "c-queue" && card.itemId);
      assert.ok(Array.isArray(card.evidence));
      assert.ok(Array.isArray(card.gaps));
      assert.ok(Array.isArray(card.humanDecisions));
      assert.ok(card.nextAction && typeof card.nextAction.owner === "string" && typeof card.nextAction.verb === "string");
      assert.equal(card.humanDecision, card.humanDecisions[0] || null);
    }
  });

  test("过渡字段不进公开 WorkCard；交付/复核证据与只读边界保留", () => {
    const projection = queueProjection();
    const byItem = new Map(projection.workCards.map((card) => [card.itemId, card]));
    const forbidden = [
      "config", "mode", "configSource", "modeSource", "priority", "readyWhen", "eligibleTeamIds",
      "dependsOn", "leaseMs", "claimableUntil", "claimable", "unclaimableReasons", "planRevision",
      "attempt", "inputHash", "outputDir", "leaseUntil", "contextManifest", "capabilityHash",
    ];
    for (const card of projection.workCards) {
      for (const key of forbidden) assert.equal(key in card, false, `${card.itemId} 不应公开过渡字段 ${key}`);
      assert.deepEqual(Object.keys(card.boundary).sort(), ["maxTokens", "maxWallMs", "workerLimit", "writeScope"]);
    }
    const running = byItem.get("u-run");
    assert.equal(running.owner.name, "执行者甲");
    assert.equal(running.owner.kind, "session");
    assert.equal(running.sessionId, "worker-run");
    assert.equal(running.claimId, "claim-run");
    assert.deepEqual(running.boundary.writeScope, ["out/"]);

    const delivered = byItem.get("u-del");
    assert.equal(delivered.state, "delivered", "自动 verifier 运行中仍保持 delivered，不提前记 verified");
    assert.equal(delivered.nextAction.owner, "agent");
    assert.equal(delivered.nextAction.verb, "auto_verify");
    assert.match(delivered.nextAction.text, /已自动派出.*独立 verifier.*queue_verify_u-del.*复核中/);
    assert.match(delivered.nextAction.text, /无需手动 verify.*无需等待真人 accepted/);
    assert.equal(delivered.humanDecisions.length, 0, "delivered 不生成真人验收请求");
    assert.ok(delivered.gaps.some((gap) => gap.includes("自动派出独立 verifier") && gap.includes("queue_verify_u-del") && gap.includes("自动记 verified") && gap.includes("无需真人接受")));
    assert.ok(!delivered.gaps.some((gap) => /等待真人|待真人|等待独立 verifier/.test(gap)));
    assert.ok(delivered.evidence.some((ev) => ev.ref === "work/deliver.md"));
    assert.ok(delivered.evidence.some((ev) => ev.ref === "work/deliver.md" && ev.kind === "file"));

    const verified = byItem.get("u-ver");
    assert.equal(verified.nextAction.owner, "none");
    assert.equal(verified.nextAction.verb, "done");
    assert.match(verified.nextAction.text, /无需真人接受/);
    assert.equal(verified.humanDecisions.length, 0);
    assert.ok(verified.evidence.some((ev) => ev.ref === "work/verify-report.md"));
    assert.ok(verified.evidence.some((ev) => ev.ref === "work/verify-deliver.md"));
    assert.equal(verified.verifiedBy, "verifier-1");
    assert.equal(verified.kind, "reduce");

    const blocked = byItem.get("u-block");
    assert.equal(blocked.nextAction.owner, "agent");
    assert.equal(blocked.nextAction.verb, "inspect");
    assert.equal(blocked.humanDecisions.length, 0);
    assert.match(blocked.gaps[0], /缺授权/);
  });

  test("真实 pending approval 保留为 humanDecision，自动 delivery_decision 被过滤", () => {
    const fixture = queueFixture();
    fixture.approvals = [{ state: "pending", requestId: "ap-1", scope: "对外发布" }];
    fixture.status = "delivered";
    const projection = buildWorkProjection({ campaigns: [fixture], now: NOW });
    const card = projection.workCards.find((item) => item.itemId === "u-del");
    const approval = card.humanDecisions.find((item) => item.kind === "approval");
    assert.ok(approval, "真实审批必须保留");
    assert.equal(approval.id, "ap-1");
    assert.equal(card.humanDecisions.some((item) => item.kind === "delivery_decision"), false);
    assert.equal(card.nextAction.humanDecision, undefined);
    // 项目层去重：8 项共享同一真实审批，只出现一次。
    const projectApprovals = projection.projects[0].humanDecisions.filter((item) => item.kind === "approval");
    assert.equal(projectApprovals.length, 1);
    assert.equal(projection.projects[0].humanDecisions.some((item) => item.kind === "delivery_decision"), false);
  });
});

describe("0045 自动独立复核：delivered nextAction 走 auto_verify，失败不冒充通过", () => {
  function singleDelivered(verification) {
    const campaign = queueFixture();
    const item = { ...campaign.workQueue.items["u-del"], verification };
    campaign.workQueue.order = ["u-del"];
    campaign.workQueue.items = { "u-del": item };
    campaign.workQueue.claims = {};
    return buildWorkProjection({
      campaigns: [campaign],
      workspaces: [{ id: "ws-1", title: "自动复核项目", path: "/proj/1" }],
      now: NOW,
    });
  }

  test("自动 verifier 派发中：工作卡与项目下一动作都为 auto_verify，等待自动收口", () => {
    const projection = singleDelivered({ state: "dispatching", nodeId: "queue_verify_u-del", attempt: 1 });
    const card = projection.workCards[0];
    assert.equal(card.state, "delivered");
    assert.equal(card.nextAction.verb, "auto_verify");
    assert.match(card.nextAction.text, /复核中/);
    assert.equal(card.humanDecisions.length, 0);
    const project = projection.projects[0];
    assert.equal(project.nextAction.verb, "auto_verify");
    assert.equal(project.nextAction.text, card.nextAction.text);
    assert.equal(project.stage, "自动复核中");
    assert.equal(project.humanDecisions.length, 0);
    assert.equal(project.finalResult, null, "复核中不自动收口、不造项目结果");
  });

  test("自动 verifier 失败或未派发：不谎称复核中，改为 inspect 原因与证据", () => {
    for (const state of ["failed", "dispatch_failed", "rejected"]) {
      const projection = singleDelivered({ state, nodeId: "queue_verify_u-del", error: "runner unavailable" });
      const card = projection.workCards[0];
      assert.equal(card.state, "delivered", `${state} 不能写成 verified`);
      assert.equal(card.nextAction.verb, "inspect");
      assert.match(card.nextAction.text, /未通过或未能派发/);
      assert.equal(card.nextAction.text.includes("已自动派出"), false);
      assert.ok(card.gaps.some((gap) => gap.includes("自动独立复核未通过或未能派发")));
      const project = projection.projects[0];
      assert.equal(project.nextAction.verb, "inspect");
      assert.equal(project.stage, "待独立复核");
      assert.equal(project.finalResult, null);
      assert.equal(project.humanDecisions.length, 0);
    }
  });
});

describe("0045 项目卡：北极星、最多三项指标、一条漏斗、结果与缺失诚实", () => {
  test("项目 seed 字段实际投影：值 0/缺失不丢失，限制三项，asOf/evidence 保真", () => {
    const projection = queueProjection();
    const project = projection.projects[0];
    assert.equal(project.northStar.label, "样本验证数");
    assert.equal(project.northStar.value, 12);
    assert.equal(project.northStar.unit, "个");
    assert.equal(project.northStar.asOf, "2026-12-22T05:00:00.000Z");
    assert.equal(project.northStar.evidence, "work/evidence.md");
    assert.equal(project.outcomeMetrics.length, 3);
    assert.equal(project.outcomeMetrics[0].value, 0, "真实 0 必须保留");
    assert.equal(project.outcomeMetrics[1].value, "4");
    assert.equal(project.funnel.title, "验证漏斗");
    assert.deepEqual(project.funnel.stages.map((stage) => stage.key), ["candidate", "probe_request", "probe_outcome", "confirmed"]);
    assert.deepEqual(project.funnel.stages.map((stage) => stage.value), [12, 7, 3, 0]);
    assert.equal(project.funnel.stages[0].asOf, "2026-12-22T05:00:00.000Z", "层未写时间时继承漏斗 asOf");
    assert.equal(project.funnel.stages[1].evidence, "work/probe.md");
    assert.equal(project.finalResult.acceptedBy, "human-reviewer", "真实 accepted 卡可形成阶段结果，但不推目标达成");
    assert.equal(project.finalResult.goalReached, null);
    assert.equal(project.finalResult.acceptedAt, "2026-12-22T05:05:00.000Z");
    for (const key of ["config", "mode", "planRevision", "priority", "eligibleTeamIds", "readyWhen"]) {
      assert.equal(key in project, false, `项目卡不应带过渡字段 ${key}`);
    }
  });

  test("缺失数据保持 null/[]，不补 0、不造漏斗/北极星/真人决定", () => {
    const projection = buildWorkProjection({
      campaigns: [{ id: "c-bare", status: "running", objective: "探索", workspaceId: "ws-x", updatedAt: "2026-12-22T05:00:00.000Z" }],
      workspaces: [{ id: "ws-x", title: "无数据项目", path: "/proj/x" }],
      metrics: [{ workspaceId: "ws-x", label: "缺值指标" }],
      now: NOW,
    });
    const project = projection.projects[0];
    assert.equal(project.northStar, null);
    assert.deepEqual(project.outcomeMetrics, []);
    assert.equal(project.funnel, null);
    assert.equal(project.finalResult, null);
    assert.deepEqual(project.humanDecisions, []);
    assert.equal(project.nextAction.owner, "agent");
    assert.equal(project.nextAction.verb, "monitor", "无 owner 的 running 不投射成等真人换绑");
  });

  test("项目报告列表汇总项目报告与团队汇报：按时间倒序、只留有界展示字段", () => {
    const projection = buildWorkProjection({
      campaigns: [{
        id: "c-report", status: "running", objective: "报告测试", workspaceId: "ws-r",
        reports: [
          { id: "cr-old", kind: "progress", text: "较早的项目报告", at: "2026-12-22T05:00:00.000Z", secret: "不得进入展示" },
          { id: "cr-new", kind: "result", text: "最新的项目报告", at: "2026-12-22T06:00:00.000Z" },
          { id: "cr-new", kind: "result", text: "最新的项目报告", at: "2026-12-22T06:00:00.000Z" },
        ],
      }],
      teams: [{ id: "team-r", workspaceId: "ws-r", name: "研究队", status: "active", assignments: [] }],
      teamReports: [{ id: "tr-r", teamId: "team-r", kind: "completed", text: "团队完成汇报", at: "2026-12-22T05:30:00.000Z" }],
      workspaces: [{ id: "ws-r", title: "报告项目", path: "/proj/r" }],
      now: NOW,
    });
    const project = projection.projects[0];
    assert.deepEqual(project.reports.map((report) => report.id), ["cr-new", "tr-r", "cr-old"], "按时间倒序且去重");
    assert.equal(project.reports[0].source, "campaign");
    assert.equal(project.reports[0].taskId, "c-report");
    assert.equal(project.reports[1].source, "team_report");
    assert.equal(project.reports[1].teamName, "研究队", "团队名从真实团队记录补齐，不猜");
    assert.equal("secret" in project.reports[0], false, "只保留有界报告字段");
    assert.equal(project.reports[0].secret, undefined);
  });

  test("独立复核完成的项目自动收口：结果卡不猜目标达成，不给 accepted/真人签收", () => {
    const projection = buildWorkProjection({
      campaigns: [{ id: "c-auto", status: "completed", objective: "完成小项", workspaceId: "ws-x",
        acceptance: { verdict: "passed", independent: true }, updatedAt: "2026-12-22T05:00:00.000Z" }],
      workspaces: [{ id: "ws-x", title: "项目", path: "/proj/x" }],
      projects: [{ workspaceId: "ws-x", goal: "目标", outcomeMetrics: [{ key: "n", label: "已复核样本", value: 8, evidence: "work/verify.md" }] }],
      now: NOW,
    });
    const card = projection.workCards[0];
    const project = projection.projects[0];
    assert.equal(card.state, "verified");
    assert.equal(card.humanDecisions.length, 0);
    assert.equal(card.nextAction.owner, "none");
    assert.equal(project.finalResult.goalReached, null, "不由 agent 推断目标已达成");
    assert.equal(project.finalResult.acceptedBy, undefined);
    assert.equal(project.finalResult.outcomeMetrics[0].value, 8);
    assert.equal(project.counts.byState.accepted || 0, 0);
    assert.equal(project.nextAction.owner, "agent");
    assert.match(project.nextAction.text, /独立复核收口/);
  });

  test("显式 finalResult 保留达成布尔值、≤3 指标、证据、残留风险与下一动作；不覆盖单一真值", () => {
    const projection = buildWorkProjection({
      campaigns: [],
      projects: [{
        workspaceId: "ws-f", name: "阶段项目",
        finalResult: {
          goalReached: false,
          outcomeMetrics: [0, 1, 2, 3].map((value) => ({ key: `r${value}`, label: `结果${value}`, value })),
          evidence: [{ kind: "file", ref: "work/result.md", asOf: "2026-12-22T05:00:00.000Z" }],
          residualRisks: ["样本量仍小", "外部依赖未确认"],
          acceptedBy: "human-owner", acceptedAt: "2026-12-22T05:10:00.000Z",
          nextAction: { owner: "agent", verb: "next", text: "扩大样本并复核下一阶段" },
          summary: "阶段目标未完全达成",
        },
      }],
      now: NOW,
    });
    const result = projection.projects[0].finalResult;
    assert.equal(result.goalReached, false);
    assert.equal(result.outcomeMetrics.length, 3);
    assert.equal(result.outcomeMetrics[0].value, 0);
    assert.equal(result.evidence[0].ref, "work/result.md");
    assert.deepEqual(result.residualRisks, ["样本量仍小", "外部依赖未确认"]);
    assert.equal(result.acceptedBy, "human-owner");
    assert.equal(result.nextAction.verb, "next");
    assert.equal(result.summary, "阶段目标未完全达成");
  });
});

describe("0045 旧载体兼容与混合计数", () => {
  test("旧 campaign：独立通过 verified；仅交付 delivered 需自动 verifier；真实签收 accepted", () => {
    const base = { workspaceId: "ws-a", updatedAt: "2026-12-22T05:00:00.000Z" };
    const projection = buildWorkProjection({
      campaigns: [
        { ...base, id: "c-ind", status: "completed", objective: "独立通过", acceptance: { verdict: "passed", independent: true } },
        { ...base, id: "c-del", status: "completed", objective: "只有交付", acceptance: { verdict: "passed", independent: false } },
        { ...base, id: "c-working", status: "completed", objective: "delivery working", acceptance: { verdict: "passed", independent: true }, delivery: { state: "working" } },
        { ...base, id: "c-human", status: "completed", objective: "真人接受", acceptance: { verdict: "passed", independent: true }, delivery: { state: "accepted", acceptedBy: "human", acceptedAt: "2026-12-22T05:10:00.000Z" } },
        { ...base, id: "c-approval", status: "delivered", objective: "有真实审批", approvals: [{ state: "pending", requestId: "ap-x", scope: "发布" }] },
        { ...base, id: "c-no-owner", status: "running", objective: "无 owner" },
      ],
      now: NOW,
    });
    const byId = new Map(projection.workCards.map((card) => [card.taskId, card]));
    assert.equal(byId.get("c-ind").state, "verified");
    assert.equal(byId.get("c-ind").nextAction.owner, "none");
    assert.equal(byId.get("c-ind").humanDecisions.length, 0);
    assert.equal(byId.get("c-ind").nextAction.text.includes("无需真人接受"), true);

    assert.equal(byId.get("c-del").state, "delivered");
    assert.equal(byId.get("c-del").nextAction.owner, "agent");
    assert.equal(byId.get("c-del").nextAction.verb, "inspect", "旧载体没有自动 verifier 派发事实，不冒充 auto_verify");
    assert.match(byId.get("c-del").nextAction.text, /尚无独立复核回执/);
    assert.equal(/由 verifier 提交|等待独立 verifier 复核/.test(byId.get("c-del").nextAction.text), false);
    assert.equal(byId.get("c-del").humanDecisions.length, 0);
    for (const id of ["c-ind", "c-del", "c-working"]) {
      const text = byId.get(id).text;
      assert.equal(/config|mode|waiting|等待真人|待真人/.test(text), false, `${id}.text 不泄漏旧配置/旧验收话术：` + text);
      assert.ok(text.includes(byId.get(id).goal));
    }
    assert.equal(byId.get("c-working").state, "verified", "delivery.state=working 不降级已独立通过的结果");

    const human = byId.get("c-human");
    assert.equal(human.state, "accepted");
    assert.equal(human.acceptedBy, "human");
    assert.equal(human.acceptedAt, "2026-12-22T05:10:00.000Z");
    assert.equal(human.nextAction.owner, "agent");
    assert.equal(human.nextAction.verb, "closeout");
    assert.equal(human.humanDecisions.length, 0, "真人已签收不再制造待决定");

    const approval = byId.get("c-approval");
    assert.equal(approval.state, "delivered");
    assert.equal(approval.humanDecisions.some((item) => item.kind === "approval"), true);
    assert.equal(approval.humanDecisions.some((item) => item.kind === "delivery_decision"), false, "自动 delivery_decision 必须被过滤");
    assert.equal(approval.nextAction.owner, "agent", "小项交付仍由 agent 自动复核，不要求真人接受");
    assert.equal(byId.get("c-no-owner").humanDecisions.length, 0);
    assert.equal(byId.get("c-no-owner").nextAction.owner, "agent", "缺 owner 不制造真人换绑请求");
  });

  test("assignment/legacy 混合计数：completed assignment 不变成 delivered 或真人待办", () => {
    const projection = buildWorkProjection({
      campaigns: [{ id: "c-1", status: "running", objective: "运行", workspaceId: "ws-1" }],
      teams: [{
        id: "team-1", workspaceId: "ws-1", name: "业务组", charter: "交付样本", status: "active", maxWorkers: 3,
        leader: { sessionId: "s-leader", name: "组长" }, sponsorSessionId: "s-projectOwner", updatedAt: "2026-12-22T05:00:00.000Z",
        assignments: [
          { id: "a-run", state: "running", startedAt: "2026-12-22T05:00:00.000Z", goal: "取样", doneWhen: "样本可回读" },
          { id: "a-done", state: "completed", startedAt: "2026-12-22T04:00:00.000Z", endedAt: "2026-12-22T05:00:00.000Z", goal: "已结束", doneWhen: "有结果", summary: "Leader 回合结束" },
        ],
      }],
      teamReports: [{ id: "tr-1", seq: 1, at: "2026-12-22T05:30:00.000Z", teamId: "team-1", assignmentId: "a-run", kind: "progress", text: "进展" }],
      legacyTasks: [
        { id: "old-approved", title: "旧已核", status: "approved", workspaceId: "ws-1" },
        { id: "old-accepted", title: "旧已接受无回执", status: "accepted", workspaceId: "ws-1" },
        { id: "old-cancel", title: "旧取消", status: "cancelled", workspaceId: "ws-1" },
      ],
      workspaces: [{ id: "ws-1", title: "混合项目", path: "/proj/mix" }],
      projectOwners: { workspaces: [{ workspaceId: "ws-1", primary: { sessionId: "s-projectOwner", name: "负责人甲", state: "active" } }] },
      metrics: [1, 2, 3, 4].map((n) => ({ workspaceId: "ws-1", key: `k${n}`, label: `指标${n}`, value: n, unit: "项", asOf: "2026-12-22T05:00:00.000Z", evidence: `work/${n}.md` })),
      now: NOW,
    });
    assert.deepEqual(projection.counts.byState, { open: 0, running: 2, delivered: 0, verified: 2, accepted: 0, closed: 1, blocked: 0, released: 0, stopped: 1 });
    assert.equal(projection.counts.total, 6);
    assert.equal(projection.counts.active, 2);
    assert.equal(projection.counts.humanDecisions, 0);
    const sum = Object.values(projection.counts.byState).reduce((a, b) => a + b, 0);
    assert.equal(sum, projection.counts.total);

    const run = projection.workCards.find((card) => card.itemId === "a-run");
    assert.equal(run.source, "team_assignment");
    assert.equal(run.state, "running");
    assert.equal(run.owner.kind, "team");
    assert.equal(run.claimId, null, "旧 assignment 没有 claimId，不拿 assignment.id 编造");
    assert.ok(run.evidence.some((ev) => ev.kind === "report" && ev.ref === "team-report:tr-1"));
    assert.ok(run.gaps.some((gap) => gap.includes("未记录结构边界")));

    const done = projection.workCards.find((card) => card.itemId === "a-done");
    assert.equal(done.state, "closed");
    assert.equal(done.legacyState, "completed");
    assert.equal(done.humanDecisions.length, 0);
    assert.equal(done.nextAction.owner, "agent");
    assert.equal(done.nextAction.verb, "inspect");

    const oldApproved = projection.workCards.find((card) => card.taskId === "old-approved");
    assert.equal(oldApproved.state, "verified");
    assert.equal(oldApproved.humanDecisions.length, 0);
    assert.equal(oldApproved.nextAction.owner, "none");
    assert.equal(projection.workCards.find((card) => card.taskId === "old-accepted").state, "verified");
    assert.equal(projection.workCards.find((card) => card.taskId === "old-cancel").state, "stopped");

    const project = projection.projects[0];
    assert.equal(project.outcomeMetrics.length, 3, "关键指标最多三项");
    assert.deepEqual(project.outcomeMetrics.map((metric) => metric.key), ["k1", "k2", "k3"]);
    assert.equal(project.teams.length, 1);
    assert.equal(project.humanDecisions.length, 0);
  });

  test("metrics 数组归一到项目：≤3，0 与 evidence 保留；sources 计数如实", () => {
    const projection = buildWorkProjection({
      campaigns: [{ id: "c-m", status: "running", objective: "x", workspaceId: "ws-m" }],
      metrics: [
        { workspaceId: "ws-m", key: "zero", label: "零值", value: 0, evidence: "work/zero.md" },
        { workspaceId: "ws-m", key: "one", label: "一", value: 1 },
        { workspaceId: "ws-m", key: "two", label: "二", value: 2 },
        { workspaceId: "ws-m", key: "three", label: "不应出现", value: 3 },
      ],
      now: NOW,
    });
    assert.equal(projection.sources.metrics, 4);
    const project = projection.projects[0];
    assert.equal(project.outcomeMetrics.length, 3);
    assert.equal(project.outcomeMetrics[0].value, 0);
    assert.equal(project.outcomeMetrics[0].evidence, "work/zero.md");
    assert.equal(project.outcomeMetrics.some((metric) => metric.key === "three"), false);
  });

  test("团队 closeout：已报待收口可见、不等同完成；终态回执失败/抑制不冒充已通知", () => {
    const projection = buildWorkProjection({
      teams: [{
        id: "team-closeout", workspaceId: "ws-closeout", name: "收口组", charter: "验证收口投影",
        status: "active", maxWorkers: 2, leader: { sessionId: "leader-closeout", name: "收口组长" },
        assignments: [
          {
            id: "a-reported", state: "running", startedAt: "2026-12-22T05:00:00.000Z",
            goal: "已报告的运行中交办", doneWhen: "等待成员收口",
            closeout: {
              phase: "reported_waiting_closeout", reason: "final_report_received",
              rounds: 1, maxRounds: 8, waitDeadlineAt: "2026-12-22T05:10:00.000Z",
              reportId: "team-report-1", reportEvidence: [{ kind: "ref", ref: "work/a.md" }], reportEvidenceCount: 1,
            },
          },
          {
            id: "a-receipt-failed", state: "failed", stopReason: "follow_up_wait_timeout",
            summary: "追等超时未收口", startedAt: "2026-12-22T04:00:00.000Z", endedAt: "2026-12-22T05:00:00.000Z",
            closeout: {
              phase: "settled", reason: "follow_up_wait_timeout", settledState: "failed",
              settledAt: "2026-12-22T05:00:00.000Z",
              receipt: { deliveryState: "failed", attempts: 2, retryable: true, error: "no_agent", lastAttemptAt: "2026-12-22T05:00:01.000Z" },
            },
          },
          {
            id: "a-receipt-suppressed", state: "failed", stopReason: "final_report_missing",
            summary: "未收到合格终局报告", startedAt: "2026-12-22T04:00:00.000Z", endedAt: "2026-12-22T05:00:00.000Z",
            closeout: {
              phase: "settled", reason: "final_report_missing", settledState: "failed",
              receipt: { deliveryState: "suppressed", attempts: 1, retryable: false, error: "projectOwner_stood_down" },
            },
          },
        ],
      }],
      teamReports: [{
        id: "team-report-1", seq: 1, at: "2026-12-22T05:05:00.000Z", teamId: "team-closeout",
        assignmentId: "a-reported", kind: "completed", text: "已报待收口，等待 worker。",
        evidence: ["work/a.md"],
      }],
      now: NOW,
    });
    const byId = new Map(projection.workCards.map((card) => [card.itemId, card]));
    const reported = byId.get("a-reported");
    assert.equal(reported.state, "running");
    assert.equal(reported.closeout.phase, "reported_waiting_closeout");
    assert.ok(reported.gaps.some((gap) => /已收到终局报告/.test(gap) && /报告不等于完成\/验收/.test(gap)),
      "已报但未收口必须显示等待原因，不得显示为完成");
    assert.match(reported.nextAction.text, /报告不等于完成或验收/);
    assert.match(reported.nextAction.text, /不重复交办/);

    const failed = byId.get("a-receipt-failed");
    assert.equal(failed.state, "blocked");
    assert.equal(failed.closeout.receipt.deliveryState, "failed");
    assert.equal(failed.closeout.receipt.attempts, 2);
    assert.ok(failed.gaps.some((gap) => /终态回执未送达/.test(gap) && /no_agent/.test(gap)),
      "回执失败必须报未送达，不得冒充通知");

    const suppressed = byId.get("a-receipt-suppressed");
    assert.equal(suppressed.closeout.receipt.deliveryState, "suppressed");
    assert.ok(suppressed.gaps.some((gap) => /终态回执被抑制/.test(gap) && /projectOwner_stood_down/.test(gap)),
      "停机闸门抑制必须与普通失败区分");
    assert.ok(!suppressed.gaps.some((gap) => /终态回执未送达/.test(gap)));
  });

  test("团队 closeout：reportEvidenceCount 取落盘总数（可 >8），缺失才回退投影数组长度", () => {
    const retained = Array.from({ length: 8 }, (_, index) => ({ kind: "ref", ref: `work/e-${index}.md` }));
    const projection = buildWorkProjection({
      teams: [{
        id: "team-count", workspaceId: "ws-count", name: "证据计数组", charter: "验证证据总数",
        status: "active", maxWorkers: 1, leader: { sessionId: "leader-count", name: "组长" },
        assignments: [
          {
            id: "a-many", state: "running", startedAt: "2026-12-22T05:00:00.000Z",
            goal: "证据超过八条", doneWhen: "收口",
            closeout: {
              phase: "reported_waiting_closeout", reason: "final_report_received",
              reportId: "tr-many", reportEvidence: retained, reportEvidenceCount: 10,
            },
          },
          {
            id: "a-missing-count", state: "running", startedAt: "2026-12-22T05:00:00.000Z",
            goal: "旧 closeout 无总数", doneWhen: "收口",
            closeout: {
              phase: "waiting_final_report", reason: "leader_turn_running",
              reportEvidence: retained.slice(0, 2),
            },
          },
        ],
      }],
      now: NOW,
    });
    const byId = new Map(projection.workCards.map((card) => [card.itemId, card]));
    assert.equal(byId.get("a-many").closeout.reportEvidenceCount, 10, "不得用投影保留的 8 条冒充总数");
    assert.equal(byId.get("a-missing-count").closeout.reportEvidenceCount, 2, "缺失总数时才回退数组长度");
  });
});

test("NR-P2-2：团队交办四类 nextAction.entry 都是公开 cluster_team action=list，并带当前 teamId", () => {
  const projection = buildWorkProjection({
    teams: [{
      id: "team-entry-contract", workspaceId: "ws-entry", name: "入口契约组", status: "active",
      assignments: [
        { id: "a-running", state: "running", startedAt: NOW, goal: "运行中", doneWhen: "可回读" },
        { id: "a-completed", state: "completed", startedAt: NOW, endedAt: NOW, goal: "旧完成", doneWhen: "有结果" },
        { id: "a-failed", state: "failed", startedAt: NOW, endedAt: NOW, goal: "失败", doneWhen: "原因" },
        { id: "a-open", state: "open", startedAt: NOW, goal: "待启动", doneWhen: "开始" },
      ],
    }],
    now: NOW,
  });
  const cards = projection.workCards.filter((card) => card.source === "team_assignment");
  assert.equal(cards.length, 4);
  for (const card of cards) {
    assert.deepEqual(card.nextAction.entry, { tool: "cluster_team", args: { action: "list", teamId: "team-entry-contract" } }, card.itemId);
  }
});
