import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import * as panelModel from "../web/panel-model.js";
import { buildWorkProjection } from "../lib/work-projection.js";

// 面板源码的静态契约：只读 web/panel.js 文本，不执行浏览器代码；另有挂载真实源码的 DOM 行为测试。
// 现行信息架构以 0045 项目工作台为准（项目 / 待决策 / 资源；价值观只在项目页底部可达），
// 旧组织/项目负责人/群页与其测试已撤，不把旧视图留给旧断言。
const source = readFileSync(new URL("../web/panel.js", import.meta.url), "utf8");
const count = (needle) => source.split(needle).length - 1;
const pmRefs = count("PM.");

describe("构建契约：panel-model 投影层挂载与防御", () => {
  test("通过 __AC_PANEL_MODEL 挂载，且构建前可运行（typeof + PM 空对象兜底）", () => {
    assert.match(source, /__AC_PANEL_MODEL/);
    assert.match(source, /typeof __AC_PANEL_MODEL !== "undefined"/);
    assert.match(source, /const PM = .*\?\s*__AC_PANEL_MODEL\s*:\s*\{\}/s);
  });

  test("投影函数集中在 PM.* 调用，且每个调用点都带兜底（PM.fn ? ... : fallback）", () => {
    assert.ok(pmRefs >= 10, "PM.* 引用过少：" + pmRefs);
    assert.match(source, /PM\.normalizeCampaign \? PM\.normalizeCampaign\(/);
    assert.match(source, /PM\.normalizeNode \? PM\.normalizeNode\(/);
    assert.match(source, /PM\.questionView \? PM\.questionView\(/);
    assert.match(source, /PM\.approvalView \? PM\.approvalView\(/);
  });

  test("面板仍以单文件原生 DOM 形式内联（无 import/export，结尾 IIFE）", () => {
    assert.doesNotMatch(source, /^\s*import\s/m);
    assert.doesNotMatch(source, /^\s*export\s/m);
    assert.match(source, /\(typeof window !== "undefined" \? window : undefined\)/);
  });

  test("旧工具/命令文案清零：面板不再指向已退出公开面的工具或 /cluster 命令", () => {
    for (const retired of ["cluster_projectOwner_ensure", "cluster_control", "cluster_budget", "cluster_accept", "cluster_reject", "cluster_report_ack", "cluster_answer"]) {
      assert.equal(source.includes(retired), false, "panel.js 不得再出现旧工具名：" + retired);
    }
    assert.equal(/\/cluster\b/.test(source), false, "panel.js 不得再出现 /cluster 命令");
    assert.equal(source.includes("buildReportAckReply"), false, "案头汇报确认不再依赖复制模板");
    assert.equal(source.includes("buildQuestionReply"), false, "案头问题卡不再生成复制模板");
    assert.equal(source.includes("deskQuestionOptionBlock"), false, "问题选项复制草稿块已移除");
    assert.match(source, /data-field", "workbench-resources-link"/);
    assert.match(source, /title", "模型强度、角色手册、并行度、实例信息与诊断"/);
  });
});

// ===========================================================================
// W61 新行为集成测试：真实面板源码 + 真实 panel-model，只用 mock fetch/state。
// 组织页（第一页）与项目负责人详情页（第二页）的聚合、懒加载、筛选、末端工作、
// 离职记录、技术细节与持久化全部走用户可见 DOM 事件驱动。
// ===========================================================================
describe("W61 新行为集成：组织页 / 项目负责人详情 / 末端工作 / 离职记录 / 技术细节 / 持久化", () => {
  const STORE_KEY = "agent-cluster:panel:view:v2";
  const EMPTY_A_KEY = "空席一";
  const EMPTY_B_KEY = "空席二";
  const AUDIT_KEY = "审计组";
  const EMPTY_A_SID = "sess-empty-a-111111111111";
  const EMPTY_B_SID = "sess-empty-b-222222222222";
  const AUDIT_SID = "sess-audit-project-owner-333333333333";
  const REVOKED_SID = "sess-revoked-primary-999999999999";
  const LEGACY_SID = "sess-legacy-old-777777";
  const ECONOMY = {
    version: 1,
    acceptance: { accepted: 4, rejected: 0, cancelled: 1, settled: 5 },
    tokens: { accepted: 4000, cancelled: 500, all: 10000 },
    tokensPerAccepted: { tokens: 4000, accepted: 4 },
    cancelledTokenShare: { cancelled: 500, total: 10000 },
  };
  const KINDS = ["unit", "verify", "integrate"];
  const TASK_SPECS = [
    { id: "c-a-run", status: "running", title: "审计执行中任务", units: "1/3", nodeCount: 3, updatedAt: "2026-12-16T12:00:00.000Z" },
    {
      id: "c-a-blocked",
      status: "blocked",
      title: "审计受阻任务",
      units: "0/2",
      nodeCount: 2,
      updatedAt: "2026-12-16T11:30:00.000Z",
      blockedReason: "等待外部授权",
      dispatch: { concurrency: 2, maxParallel: 4, verificationMode: "independent" },
    },
    { id: "c-a-cancel-new", status: "cancelled", title: "审计取消较新任务", units: "1/2", nodeCount: 2, updatedAt: "2026-12-16T10:00:00.000Z" },
    { id: "c-a-complete", status: "completed", title: "审计已完成任务", units: "2/2", nodeCount: 2, updatedAt: "2026-12-16T09:00:00.000Z" },
    { id: "c-a-cancel-old", status: "cancelled", title: "审计取消较早任务", units: "0/1", nodeCount: 1, updatedAt: "2026-12-16T08:00:00.000Z" },
    { id: "c-a-failed-oldest", status: "failed", title: "审计失败最旧任务", units: "0/4", nodeCount: 4, updatedAt: "2026-12-16T07:00:00.000Z" },
  ];
  const ORG_LOADED_IDS = ["c-a-run", "c-a-blocked"];
  const ORG_VISIBLE_IDS = ["c-a-run", "c-a-blocked", "c-a-cancel-new", "c-a-complete", "c-a-cancel-old"];
  const DETAIL_ALL_IDS = ["c-a-run", "c-a-blocked", "c-a-cancel-new", "c-a-complete", "c-a-cancel-old", "c-a-failed-oldest"];
  const DETAIL_TERMINAL_IDS = ["c-a-cancel-new", "c-a-complete", "c-a-cancel-old", "c-a-failed-oldest"];
  const DETAIL_OPEN_IDS = ["c-a-run", "c-a-blocked"];
  const ALL_AUDIT_NODE_COUNT = 14;

  function nodeStatusFor(taskStatus, index, count) {
    if (taskStatus === "running") return index === count - 1 ? "running" : "completed";
    if (taskStatus === "blocked") return index === count - 1 ? "blocked" : "completed";
    return taskStatus;
  }

  function buildNodes(task) {
    const out = [];
    const base = Date.parse(task.updatedAt);
    for (let i = 0; i < task.nodeCount; i += 1) {
      const status = nodeStatusFor(task.status, i, task.nodeCount);
      const nodeId = "n-" + task.id + "-" + (i + 1);
      const ended = status === "running" || status === "blocked" ? {} : { endedAt: new Date(base - i * 1000).toISOString() };
      out.push({
        id: nodeId,
        kind: KINDS[i % KINDS.length],
        title: "执行体 " + task.id + "-" + (i + 1),
        status,
        summary: "节点结论：" + nodeId + " 已留痕",
        sessionId: "sess-leaf-" + task.id + "-" + (i + 1),
        nodeMode: "subagent",
        durationMs: 1200 + i * 100,
        updatedAt: new Date(base - i * 1000).toISOString(),
        ...ended,
      });
    }
    return out;
  }

  function buildW61Fixture(options = {}) {
    const noActiveProjectOwner = options.noActiveProjectOwner === true;
    const nodesById = {};
    const rawCampaigns = [];
    if (!noActiveProjectOwner) {
      for (const task of TASK_SPECS) {
        nodesById[task.id] = buildNodes(task);
        const summary = {
          id: task.id,
          status: task.status,
          objective: task.title,
          units: task.units,
          nodes: task.nodeCount,
          workspaceId: AUDIT_KEY,
          supervisor: { sessionId: AUDIT_SID, agent: "审计项目负责人" },
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: task.updatedAt,
        };
        if (task.blockedReason) summary.blockedReason = task.blockedReason;
        if (task.dispatch) summary.dispatch = task.dispatch;
        rawCampaigns.push({ summary, detail: {} });
      }
      // 同工作区里已不在在岗名册的监工遗留任务 → 组织页历史监工折叠 + 审计详情的历届经办。
      nodesById["c-legacy-old"] = [];
      rawCampaigns.push({
        summary: {
          id: "c-legacy-old",
          status: "completed",
          objective: "审计旧监工遗留任务",
          units: "1/1",
          nodes: 0,
          workspaceId: AUDIT_KEY,
          supervisor: { sessionId: LEGACY_SID, agent: "旧监工" },
          createdAt: "2026-12-15T00:00:00.000Z",
          updatedAt: "2026-12-15T06:00:00.000Z",
        },
        detail: {},
      });
      // 没有任何监工/项目负责人/owner/singleInterface 线索 → 未归口。
      nodesById["c-orphan-no-projectOwner"] = [];
      rawCampaigns.push({
        summary: {
          id: "c-orphan-no-projectOwner",
          status: "running",
          objective: "无监工散单",
          units: "0/1",
          nodes: 0,
          createdAt: "2026-12-16T00:30:00.000Z",
          updatedAt: "2026-12-16T13:00:00.000Z",
        },
        detail: {},
      });
    }
    const workspaces = noActiveProjectOwner
      ? []
      : [
          {
            workspaceId: EMPTY_A_KEY,
            primary: {
              projectOwnerId: "project-owner-empty-a",
              sessionId: EMPTY_A_SID,
              name: "空席一项目负责人",
              state: "active",
              occupancy: { state: "idle", busyMsToday: 0, nudgesToday: 0 },
            },
            tempCandidates: [],
            ended: [],
          },
          {
            workspaceId: EMPTY_B_KEY,
            primary: {
              projectOwnerId: "project-owner-empty-b",
              sessionId: EMPTY_B_SID,
              name: "空席二项目负责人",
              state: "active",
              occupancy: { state: "idle", busyMsToday: 0, nudgesToday: 0 },
            },
            tempCandidates: [],
            ended: [],
          },
          {
            workspaceId: AUDIT_KEY,
            primary: {
              projectOwnerId: "project-owner-audit-0001",
              sessionId: AUDIT_SID,
              name: "审计项目负责人",
              state: "active",
              objective: "审计全盘交付与口径复核",
              occupancy: {
                state: "busy",
                busyForMs: 125000,
                busyMsToday: 600000,
                nudgesToday: 3,
                sampleIntervalMs: 60000,
              },
            },
            tempCandidates: [],
            ended: [
              {
                role: "primary",
                state: "revoked",
                projectOwnerId: "project-owner-audit-prev-0001",
                sessionId: REVOKED_SID,
                name: "前任审计",
                createdAt: "2026-12-01T00:00:00.000Z",
                expiresAt: "2026-12-10T00:00:00.000Z",
                occupancy: { state: "idle" },
              },
            ],
          },
        ];
    const payload = {
      ok: true,
      scope: "all",
      total: rawCampaigns.length,
      campaigns: rawCampaigns,
      projectOwners: { workspaces },
      economy: JSON.parse(JSON.stringify(ECONOMY)),
      manuals: [{ id: "execution", role: "execution", version: "1.0.0", origin: "builtin" }],
      archivedSupervisors: {},
      supervisors: [],
    };
    return { payload, nodesById, taskSpecs: TASK_SPECS, noActiveProjectOwner };
  }

  function makeW61Fetch(fixture) {
    const calls = [];
    const fetch = (url, init) => {
      const raw = String(url);
      const parsed = new URL(raw, "http://127.0.0.1:59219");
      const call = {
        url: raw,
        path: parsed.pathname,
        params: Object.fromEntries(parsed.searchParams.entries()),
        init: init || {},
      };
      calls.push(call);
      let body = { ok: true };
      if (/\/api\/state$/.test(parsed.pathname)) {
        body = fixture.payload;
      } else if (/\/api\/campaign$/.test(parsed.pathname)) {
        const id = call.params.id;
        const isOrgNodeLoad = call.params.lean === "1" && call.params.limit === "200";
        if (isOrgNodeLoad) {
          body = { ok: true, topology: { nodes: fixture.nodesById[id] || [] } };
        } else {
          const spec = (fixture.taskSpecs || []).find((item) => item.id === id);
          body = {
            ok: true,
            campaign: spec
              ? { id: spec.id, status: spec.status, objective: spec.title, units: spec.units, updatedAt: spec.updatedAt }
              : { id: id || "unknown", status: "running", objective: "旧详情", updatedAt: "2026-12-16T12:00:00.000Z" },
            nodes: fixture.nodesById[id] || [],
            constraints: [],
            approvals: [],
            events: [],
            ledger: [],
          };
        }
      } else if (/\/api\/models$/.test(parsed.pathname)) {
        body = { ok: true, models: [], overrides: { version: 1, models: {} } };
      } else if (/\/api\/manuals$/.test(parsed.pathname)) {
        body = { ok: true, manuals: fixture.payload.manuals || [] };
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify(body)),
      });
    };
    fetch.calls = calls;
    return fetch;
  }

  function clickEl(el, event) {
    assert.ok(el, "要点击的元素不存在");
    const handlers = el.listeners && el.listeners.get ? el.listeners.get("click") : null;
    assert.ok(handlers && handlers.length, "元素没有 click 监听器");
    return handlers[0](event || {});
  }

  function orgNodeCalls(calls) {
    return calls.filter((call) => /\/api\/campaign$/.test(call.path) && call.params.lean === "1" && call.params.limit === "200");
  }

  function detailTask(root, id) {
    return root.querySelectorAll('[data-field="detail-task"]').find((el) => el.getAttribute("data-campaign-id") === id);
  }

  function detailTaskIds(root) {
    return root.querySelectorAll('[data-field="detail-task"]').map((el) => el.getAttribute("data-campaign-id")).sort();
  }

  function switchFor(root, key) {
    return root.querySelectorAll('[data-field="project-owner-switch"]').find((el) => el.getAttribute("data-project-owner-key") === key);
  }

  function statusFilterButton(root, status) {
    return root.querySelectorAll('[data-field="project-owner-filter-status-btn"]').find((el) => el.getAttribute("data-status") === status);
  }

  // W63：组织首屏 / 详情默认视图 / 展开已结束与离任记录后，任何可见文本、title、aria-label 都不暴露内部 ID。
  function assertNoRawOrgIds(root, where) {
    const rawIds = [EMPTY_A_SID, EMPTY_B_SID, AUDIT_SID, REVOKED_SID, LEGACY_SID, "project-owner-empty-a", "project-owner-empty-b", "project-owner-audit-0001", "project-owner-audit-prev-0001"];
    const sessionLinks = [];
    const visit = (el) => {
      if (!el || el.nodeType !== 1) return;
      const tag = String(el.tagName || "").toUpperCase();
      if (tag === "STYLE" || tag === "SCRIPT") return;
      const texts = [String(el._text || ""), el.getAttribute("title"), el.getAttribute("aria-label")].filter(Boolean);
      for (const text of texts) {
        assert.equal(/session-[A-Za-z0-9_-]/.test(text) || /projectOwner_[A-Za-z0-9_-]/.test(text) || /c2026[A-Za-z0-9_-]/.test(text), false, where + " 暴露了原始内部 ID 文本：" + text.slice(0, 120));
        for (const rawId of rawIds) {
          assert.equal(text.includes(rawId), false, where + " 暴露了内部 ID " + rawId + "：" + text.slice(0, 120));
        }
      }
      if (String(el.className || "").split(/\s+/).includes("ac-session-link")) sessionLinks.push(el);
      for (const child of el.childNodes || []) visit(child);
    };
    visit(root);
    return sessionLinks;
  }

  async function mountW61(options = {}) {
    const fixture = buildW61Fixture(options);
    const fetch = makeW61Fetch(fixture);
    const mounted = mountPanel({ source: instrumentPanelSource(source), panelModel, fetch });
    await flushMicrotasks();
    // fake window 的 setTimeout 不自动跑；懒加载完成后手动重绘一次让缓存落到 DOM（与 W34 测试同法）。
    mounted.win.__acTest.render();
    await flushMicrotasks();
    return { ...mounted, fixture, fetch, calls: fetch.calls };
  }

  // W63：终态节点只在用户显式展开任务时按需拉取；需要观察终态节点/末端工作时逐个展开。
  async function expandAllTerminalTasks(h) {
    const hook = h.win.__acTest;
    for (const id of DETAIL_TERMINAL_IDS) {
      const card = detailTask(h.root, id);
      assert.ok(card, "展开终态前应处在可见终态的筛选视图：" + id);
      if (card.getAttribute("data-expanded") === "false") clickEl(card.querySelector('[data-field="detail-task-toggle"]'));
    }
    await flushMicrotasks();
    hook.render();
    await flushMicrotasks();
  }

  async function enterAuditDetail(h) {
    const hook = h.win.__acTest;
    const open = h.root
      .querySelectorAll('[data-field="org-project-owner-open-detail"]')
      .find((el) => el.getAttribute("data-project-owner-key") === AUDIT_KEY);
    clickEl(open);
    assert.equal(hook.dock.view, "list", "点击审计项目负责人的查看详情应进入第二页（view 仍 list）");
    assert.equal(hook.dock.selectedProjectOwnerKey, AUDIT_KEY);
    await flushMicrotasks();
    hook.render();
    await flushMicrotasks();
  }









});

describe("信息架构 W69：组织｜待决策｜资源｜价值观 四个一级区，其余都是组织内钻取", () => {

  test("待决策区只把可操作项算进 n，历史只读且提示未回复不等于同意", () => {
    assert.match(source, /function attentionNumber\(\)/);
    assert.match(source, /未回复不等于同意/);
    assert.match(source, /审批历史（只读/);
    assert.match(source, /只影响展示与筛选|只读/);
  });

  test("自主推进（autonomy=auto）与延后项在详情可见", () => {
    assert.match(source, /autonomy/);
    assert.match(source, /deferredUnits|不可逆部分保持 deferred|自主推进/);
  });
});

describe("节点硬权限（W25）：三档展示与只读验收", () => {
  test("源码锁定三档文案与醒目样式，且没有授权申请入口", () => {
    assert.match(source, /PERMISSION_LABELS = \{ readonly: "只读", workspace: "工作区", full: "完全" \}/);
    assert.match(source, /ac-permission-full/);
    assert.match(source, /只读（验收）/);
    assert.match(source, /data-permission-inferred/);
    assert.doesNotMatch(source, /授权申请/);
    assert.doesNotMatch(source, /申请权限|申请能力/);
    assert.doesNotMatch(source, /\/api\/permissions/);
  });

  test("permissionBadge：三档文案 / full 醒目 / 未知值 fail-closed / 推断标注", () => {
    const { win } = bootPanel({ source: instrumentPanelSource(source) });
    const hook = win.__acTest;
    const full = hook.permissionBadge("full", false);
    assert.match(full.textContent, /权限：完全/);
    assert.match(full.className, /ac-permission ac-permission-full/);
    assert.match(full.className, /ac-tone-bad/);
    assert.equal(full.getAttribute("data-permission"), "full");
    assert.equal(full.getAttribute("data-permission-inferred"), null);

    const workspace = hook.permissionBadge("workspace", false);
    assert.match(workspace.textContent, /权限：工作区/);
    assert.match(workspace.className, /ac-tone-warn/);

    const fallback = hook.permissionBadge("root", false);
    assert.match(fallback.textContent, /权限：只读/, "未知权限显示只读，不显示 unknown");

    const inferred = hook.permissionBadge("workspace", true);
    assert.equal(inferred.getAttribute("data-permission-inferred"), "1");
  });

  test("nodePermissionBadge：verify/audit 恒「只读（验收）」，unit 用自身权限", () => {
    const { win } = bootPanel({ source: instrumentPanelSource(source) });
    const hook = win.__acTest;
    const verify = hook.nodePermissionBadge({ id: "v1", kind: "verify", permission: "workspace" }, "");
    assert.equal(verify.textContent, "只读（验收）");
    assert.equal(verify.getAttribute("data-permission"), "readonly");
    assert.equal(verify.getAttribute("data-permission-note"), "verify-readonly");

    const audit = hook.nodePermissionBadge({ id: "a1", kind: "audit" }, "");
    assert.equal(audit.textContent, "只读（验收）");

    const unit = hook.nodePermissionBadge({ id: "u1", kind: "unit", permission: "full" }, "");
    assert.match(unit.textContent, /完全/);
    assert.match(unit.className, /ac-permission-full/);
  });

  test("旧 campaign 权限按阶梯推断；显式 permission 优先且不推断 full", () => {
    const { win } = bootPanel({ source: instrumentPanelSource(source) });
    const hook = win.__acTest;
    const ro = hook.campaignPermissionView({ stage: "s1" });
    assert.equal(ro.permission, "readonly");
    assert.equal(ro.inferred, true);
    const ws = hook.campaignPermissionView({ stage: "s2" });
    assert.equal(ws.permission, "workspace");
    assert.equal(ws.inferred, true);
    const readOnlyTask = hook.campaignPermissionView({ stage: "S3", taskSpec: { writeMode: "readOnly" } });
    assert.equal(readOnlyTask.permission, "readonly");
    assert.equal(hook.campaignPermissionView({}).permission, "readonly", "缺阶段 fail-closed 只读");
    const explicit = hook.campaignPermissionView({ stage: "s1", permission: "full", permissionInferred: false });
    assert.equal(explicit.permission, "full");
    assert.equal(explicit.inferred, false);
  });

  test("projectCampaign/projectNode 把权限补进投影对象，详情头与概览可渲染", () => {
    const { win, root, dispose } = mountPanel({ source: instrumentPanelSource(source) });
    const hook = win.__acTest;
    const campaign = hook.projectCampaign({ id: "c1", objective: "目标", status: "running", stage: "s3", counts: {}, tokens: { input: 0, output: 0 } });
    assert.equal(campaign.permission, "workspace");
    assert.equal(campaign.permissionInferred, true);
    assert.equal(campaign.defaultPermissionHint, "按任务阶段推断");
    const unit = hook.projectNode({ id: "u1", kind: "unit", status: "pending" });
    assert.equal(unit.permission, "readonly");
    assert.equal(unit.permissionInferred, true);

    const head = hook.renderDetailHead(campaign);
    const chip = head.querySelector(".ac-permission");
    assert.ok(chip, "详情头应渲染权限 badge");
    assert.match(chip.textContent, /工作区/);
    assert.equal(chip.getAttribute("data-permission"), "workspace");

    const overviewRow = hook.permissionOverviewRow(campaign);
    assert.match(overviewRow.textContent, /权限/);
    assert.match(overviewRow.textContent, /按任务阶段推断/);

    root.appendChild(head);
    assert.ok(root.querySelector(".ac-permission"));
    dispose();
  });
});

describe("约束管理（v3）", () => {
  test("读、写都走 /api/constraints，并带 revision / hash 乐观并发字段", () => {
    assert.ok(count("/api/constraints") >= 2, "约束路由引用不足");
    assert.match(source, /baseRevision/);
    assert.match(source, /expectedActiveHash/);
  });

  test("支持新增 / 替换 / 撤回，覆盖范围与时机、验收方式等结构化字段", () => {
    assert.match(source, /"add"/);
    assert.match(source, /"supersede"/);
    assert.match(source, /"withdraw"/);
    assert.match(source, /enforcement/);
    assert.match(source, /validation/);
    assert.match(source, /timing/);
  });

  test("提交前给出本地生效预览，不可投递时明确进入安全点暂停", () => {
    assert.match(source, /安全点暂停/);
    assert.match(source, /steer/);
    assert.match(source, /下一个 revision|下一[个]?次/);
    assert.match(source, /失效|stale/);
  });

  test("冲突（409）与非法（422）错误码有中文文案", () => {
    assert.match(source, /stale_revision/);
    assert.match(source, /base_revision_mismatch/);
    assert.match(source, /key_conflict|语义|静态/);
  });
});

describe("审批语义（v3）", () => {
  test("待决策主卡直接给三按钮：批准当前范围 / 调整范围 / 放弃", () => {
    assert.match(source, /批准当前范围/);
    assert.match(source, /调整范围/);
    assert.match(source, /放弃/);
    assert.match(source, /approveNow/);
  });

  test("批准前展示执行版本、约束版本、工作区、写入范围与过期时间", () => {
    assert.match(source, /执行版本/);
    assert.match(source, /约束版本/);
    assert.match(source, /写入范围/);
    assert.match(source, /过期/);
  });

  test("终态任务不提供控制写操作", () => {
    assert.match(source, /任务已结束：面板只读/);
  });

  test("调整范围按范围文本提交，不把字符串 scope 再 stringify 成带引号 JSON", () => {
    assert.match(source, /typeof approval\.scope === "string"/, "scope 是字符串时必须原样展示");
    assert.match(source, /var scope = String\(dock\.approval\.scopeText \|\| ""\)\.trim\(\)/, "提交时按纯文本范围传递");
    assert.doesNotMatch(source, /范围必须是合法 JSON（对象）/, "旧 JSON 对象限制必须移除");
  });
});

describe("资源区与创建流程", () => {
  test("资源区含模型强度 / 角色手册 / 实例信息，并说明是环境级共享配置", () => {
    assert.match(source, /环境级共享配置/);
    assert.match(source, /模型强度/);
    assert.match(source, /角色手册/);
    assert.match(source, /实例信息/);
  });

  test("模型强度：只能人工标记，未标记不参与自动选型（文案与行内 badge 同步）", () => {
    assert.match(source, /未标记的模型不会被自动选中，标记后参与选型/);
    assert.match(source, /强度：未标记（不参与自动选型）/);
    assert.match(source, /只能由人类在下方手动标记/);
    assert.doesNotMatch(source, /（推断）/);
    assert.doesNotMatch(source, /自动（按能力推断）/);
    const { win } = bootPanel({ source: instrumentPanelSource(source) });
    const unmarked = win.__acTest.renderModelRow({
      key: "acme/mystery-model",
      name: "Mystery Model",
      available: true,
      tier: null,
      family: "other",
      roles: null,
    }, null);
    assert.match(unmarked.textContent, /未标记/);
    assert.match(unmarked.textContent, /强度：未标记（不参与自动选型）/);
    assert.doesNotMatch(unmarked.textContent, /推断/);

    const marked = win.__acTest.renderModelRow({
      key: "acme/marked-model",
      name: "Marked Model",
      available: true,
      tier: 3,
      family: "other",
      roles: null,
    }, { tier: 3 });
    assert.match(marked.textContent, /人工强度 3/);
    assert.doesNotMatch(marked.textContent, /人工强度 3（推断）/);
  });

  test("模型行提供停用/启用开关：无额度模型可在后台关闭，调度会跳过", () => {
    const { win } = bootPanel({ source: instrumentPanelSource(source) });
    const row = win.__acTest.renderModelRow({
      key: "provider-a/deepseek-flash",
      name: "DeepSeek Flash",
      available: false,
      tier: 3,
      family: "deepseek",
      roles: null,
    }, { available: false });
    assert.match(row.textContent, /启用该模型/);
    assert.match(row.textContent, /不可用/);

    const enabled = win.__acTest.renderModelRow({
      key: "deepseek-official/deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
      available: true,
      tier: 3,
      family: "deepseek",
      roles: null,
    }, null);
    assert.match(enabled.textContent, /停用该模型/);
    assert.doesNotMatch(enabled.textContent, /不可用/);
  });

  test("任务由项目负责人会话创建：面板不再有人类创建表单（工作区/阶梯/风险门/自主度/写入模式/角色手册）", () => {
    assert.match(source, /任务由项目负责人会话创建：在会话里直接说目标，插件按固定模板自动建任务；人类只需在待决策里回答\/审批，或回会话补充要求。/);
    assert.match(source, /function renderCreateNote\(\)/);
    // 旧创建表单的字段标签、按钮与提交函数都不允许回退。
    assert.doesNotMatch(source, /工作区（必选/);
    assert.doesNotMatch(source, /执行阶梯/);
    assert.doesNotMatch(source, /风险门/);
    assert.doesNotMatch(source, /直接创建（受信表单）/);
    assert.doesNotMatch(source, /在项目负责人会话中创建/);
    assert.doesNotMatch(source, /function renderCreate\(\)/);
    assert.doesNotMatch(source, /openSupervisorForCreate/);
    assert.doesNotMatch(source, /validateStart|startPayload|submitStart/);
    assert.doesNotMatch(source, /dock\.start\b/);
    assert.doesNotMatch(source, /\/api\/start/);
  });
});

describe("节点与证据", () => {
  test("节点窗口/当前筛选不改变验收分母", () => {
    assert.match(source, /验收分母/);
    assert.match(source, /不改变验收分母/);
    assert.match(source, /当前筛选只影响展示与筛选/);
  });

  test("节点检查器展示执行版本、实际模型、约束核对与产物证据", () => {
    assert.match(source, /实际模型/);
    assert.match(source, /约束核对/);
    assert.match(source, /产物/);
    assert.match(source, /历史验收/);
  });
});

describe("历史页签：账本 / 事件 / 审批历史", () => {
  test("详情里有历史（账本/事件）页签，已删除功能未回退", () => {
    assert.match(source, /历史（账本\/事件）/);
    assert.match(source, /renderHistoryTab/);
    assert.match(source, /renderLedgerTab|账本/);
    assert.match(source, /renderEventsTab|事件/);
  });
});

describe("响应式 / 可访问性 / DAG（v3 收口）", () => {
  test("三档真实 @media 断点：<640 纵向、640–959 横滚、>=960 四列；列宽 >=160px", () => {
    assert.match(source, /@media \(max-width:640px\)/);
    assert.match(source, /@media \(min-width:641px\) and \(max-width:959px\)/);
    assert.match(source, /@media \(max-width:959px\)/);
    assert.match(source, /@media \(min-width:960px\)/);
    assert.match(source, /min-width:160px/);
    assert.match(source, /grid-template-columns:repeat\(4,minmax\(160px,1fr\)\)/);
  });

  test("可读性/触达（W69 字号下限）：辅助不小于 12px、正文控件 13px 级、点击区 24，长文本换行且不整页横滚", () => {
    assert.match(source, /font-size:12px/);
    assert.match(source, /font-size:13px/);
    assert.doesNotMatch(source, /font-size:(?:[0-9]|10|11)px/, "不得出现小于 12px 的字号");
    assert.match(source, /min-height:24px/);
    assert.match(source, /overflow-wrap:anywhere/);
    assert.match(source, /\.ac-root\{overflow-x:hidden/);
  });

  test("键盘与焦点：tab/按钮可聚焦、focus-visible、Esc 关闭弹层、reduced-motion 降级", () => {
    assert.match(source, /:focus-visible/);
    assert.match(source, /prefers-reduced-motion:reduce/);
    assert.match(source, /event\.key !== "Escape"/);
    assert.match(source, /function closeTopLayer/);
    assert.match(source, /setAttribute\("role", "tablist"\)/);
    assert.match(source, /aria-selected/);
  });

  test("破坏性动作二次确认：删除 / 放弃；批准单击直接提交", () => {
    assert.match(source, /确认删除？/);
    assert.match(source, /确认放弃？/);
    assert.match(source, /confirmDelete/);
    assert.match(source, /批准当前范围/);
    assert.doesNotMatch(source, /确认批准？/);
  });

  test("大 DAG：phase/组聚合、未展开数量与截断原因（节点窗口 / MAX_EDGES）", () => {
    assert.match(source, /pmGroupTopology\(dock\.nodes, NODES_MAX\)/);
    assert.match(source, /未展开/);
    assert.match(source, /节点窗口/);
    assert.match(source, /MAX_EDGES/);
    assert.match(source, /边线截断/);
  });

  test("证据四态与历史/约束徽标：四态、当时版本已验收、delivery/ack/stale", () => {
    assert.match(source, /available: \{ label: "可用"/);
    assert.match(source, /missing: \{ label: "缺失"/);
    assert.match(source, /changed: \{ label: "已变更"/);
    assert.match(source, /contentExpired: \{ label: "内容过期"/);
    assert.match(source, /当时版本已验收/);
    assert.match(source, /data-delivery/);
    assert.match(source, /回执（ack）已确认/);
    assert.match(source, /旧版本（stale）/);
  });

  test("验收分母 = 全量 units；筛选后标题写「当前筛选」，加载更多不改分母", () => {
    assert.match(source, /验收分母 = 全量 units/);
    assert.match(source, /当前筛选（节点列表）/);
    assert.match(source, /加载更多」都不改变分母/);
  });

  test("待决策 n 与列表一致（加载明细后逐条计数）", () => {
    assert.match(source, /function attentionLoadedCount/);
    assert.match(source, /attentionLoadedCount\(\)/);
    assert.match(source, /标题 n 与下方可操作明细逐条一致/);
  });
});

// ---------- 最小 DOM stub：在 VM 里真实执行 web/panel.js ----------
// desktop 真机白屏的直接原因是 doRender 把 null（无 notice / 无注入警告时的返回值）
// 直接交给了 appendChild。静态断言锁不住这类运行时错误，这里用一个只实现面板所需
// API 的 DOM stub 跑真实挂载，断言：不抛错、骨架完整、notice 有/无都正确。

const SELECTOR_TOKEN_RE = /([.#]?)([A-Za-z_][\w-]*)|\[([A-Za-z_][\w-]*)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;

function compileSelector(selector) {
  const checks = [];
  SELECTOR_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = SELECTOR_TOKEN_RE.exec(String(selector)))) {
    if (match[3]) {
      const attr = match[3];
      const expected = match[4] !== undefined ? match[4] : (match[5] !== undefined ? match[5] : match[6]);
      checks.push((el) => {
        const actual = el.getAttribute(attr);
        if (actual === null) return false;
        return expected === undefined || actual === expected;
      });
    } else if (match[1] === ".") {
      const cls = match[2];
      checks.push((el) => String(el.className || "").split(/\s+/).indexOf(cls) >= 0);
    } else if (match[1] === "#") {
      const id = match[2];
      checks.push((el) => el.id === id);
    } else {
      const tag = match[2].toUpperCase();
      checks.push((el) => el.tagName === tag);
    }
  }
  return (el) => !!el && el.nodeType === 1 && checks.every((fn) => fn(el));
}

function walkDom(node, visit) {
  const children = node && node.childNodes ? node.childNodes.slice() : [];
  for (const child of children) {
    visit(child);
    walkDom(child, visit);
  }
}

class FakeElement {
  constructor(tagName, ownerDocument, nodeType) {
    this.nodeType = nodeType || 1;
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.childNodes = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.className = "";
    this.id = "";
    this.style = {};
    this.scrollTop = 0;
    this.value = "";
    this.disabled = false;
    this.listeners = new Map();
    this._text = "";
  }

  get firstChild() {
    return this.childNodes.length ? this.childNodes[0] : null;
  }

  get textContent() {
    return this._text + this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(value) {
    this._text = value === undefined || value === null ? "" : String(value);
    this.childNodes.forEach((child) => { child.parentNode = null; });
    this.childNodes = [];
  }

  appendChild(child) {
    // 与真实 DOM 一致：传入 null 必须抛 TypeError（W9 白屏就是这个错误）。
    if (!child || (child.nodeType !== 1 && child.nodeType !== 11)) {
      throw new TypeError("appendChild: parameter 1 is not of type 'Node'");
    }
    if (child.nodeType === 11) {
      child.childNodes.slice().forEach((grand) => this.appendChild(grand));
      child.childNodes = [];
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild(child) {
    const index = this.childNodes.indexOf(child);
    if (index >= 0) {
      this.childNodes.splice(index, 1);
      child.parentNode = null;
    }
    return child;
  }

  insertBefore(child, reference) {
    const index = reference ? this.childNodes.indexOf(reference) : -1;
    child.parentNode = this;
    if (index < 0) this.childNodes.push(child);
    else this.childNodes.splice(index, 0, child);
    return child;
  }

  setAttribute(name, value) {
    this.attributes.set(String(name), String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }

  removeEventListener(type, handler) {
    const list = this.listeners.get(type);
    if (!list) return;
    const index = list.indexOf(handler);
    if (index >= 0) list.splice(index, 1);
  }

  contains(node) {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
  }

  querySelector(selector) {
    const matches = compileSelector(selector);
    let found = null;
    walkDom(this, (el) => {
      if (!found && el !== this && matches(el)) found = el;
    });
    return found;
  }

  querySelectorAll(selector) {
    const matches = compileSelector(selector);
    const out = [];
    walkDom(this, (el) => {
      if (el !== this && matches(el)) out.push(el);
    });
    return out;
  }

  focus() {}
  blur() {}
  click() {}
  select() {}
  setSelectionRange() {}
}

function createDocument() {
  const doc = {
    nodeType: 9,
    activeElement: null,
    hidden: false,
    documentElement: null,
    head: null,
    body: null,
    createElement(tag) {
      return new FakeElement(tag, doc);
    },
    createElementNS(namespace, tag) {
      const el = new FakeElement(tag, doc);
      el.namespaceURI = namespace;
      return el;
    },
    createDocumentFragment() {
      return new FakeElement("#fragment", doc, 11);
    },
    getElementById(id) {
      let found = null;
      walkDom(doc.documentElement, (el) => {
        if (!found && el.nodeType === 1 && el.id === id) found = el;
      });
      return found;
    },
    addEventListener() {},
    removeEventListener() {},
    execCommand() {
      return false;
    },
  };
  doc.documentElement = new FakeElement("html", doc);
  doc.head = new FakeElement("head", doc);
  doc.documentElement.appendChild(doc.head);
  doc.body = new FakeElement("body", doc);
  doc.documentElement.appendChild(doc.body);
  return doc;
}

function createPanelWindow(options) {
  const opts = options || {};
  const doc = createDocument();
  let timerSeq = 0;
  // W64：假 window 扩成可测 EventTarget：记录监听器、可派发事件；location.hash 可写且变更会触发 hashchange；
  // history 记录调用（pushState/replaceState 应恒为 0）；不实现 popstate 自动派发。
  const listeners = new Map();
  const historyCalls = [];
  let hashValue = "";
  function normalizeHash(v) {
    const s = v === undefined || v === null ? "" : String(v);
    return s && s.charAt(0) !== "#" ? "#" + s : s;
  }
  // W69：路由真源是 location.hash；测试可按初始 hash 直达（如 #/decisions 完整案头、#/org/<群>、#/task/<id>）。
  hashValue = normalizeHash(opts.initialHash || opts.hash || "");
  const win = {
    document: doc,
    navigator: { clipboard: null },
    sessionStorage: {
      getItem() { return null; },
      setItem() {},
      removeItem() {},
    },
    localStorage: {
      getItem() { return null; },
      setItem() {},
      removeItem() {},
    },
    // 面板用 fake 定时器即可：挂载路径只依赖「清空/安排」不依赖真实回调。
    setTimeout(fn, ms) {
      if (opts.realTimers) return setTimeout(fn, ms);
      timerSeq += 1;
      return timerSeq;
    },
    clearTimeout() {},
    setInterval() { timerSeq += 1; return timerSeq; },
    clearInterval() {},
    // 默认挂起：只验证同步渲染骨架。需要跑数据加载的用例通过 opts.fetch 注入。
    fetch: opts.fetch || function () { return new Promise(() => {}); },
    addEventListener(type, fn) {
      if (typeof fn !== "function") return;
      const arr = listeners.get(String(type)) || [];
      arr.push(fn);
      listeners.set(String(type), arr);
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(String(type)) || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
      if (arr.length === 0) listeners.delete(String(type));
    },
    dispatchEvent(event) {
      const ev = typeof event === "string" ? { type: event } : event;
      if (!ev || !ev.type) return true;
      ev.target = ev.target || win;
      ev.currentTarget = win;
      const arr = (listeners.get(String(ev.type)) || []).slice();
      for (const fn of arr) fn.call(win, ev);
      return !ev.defaultPrevented;
    },
  };
  win.location = {
    origin: "http://127.0.0.1:59219",
    get hash() { return hashValue; },
    set hash(v) {
      const next = normalizeHash(v);
      if (next === hashValue) return;
      const prev = hashValue;
      hashValue = next;
      win.dispatchEvent({ type: "hashchange", oldURL: "http://127.0.0.1:59219/" + prev, newURL: "http://127.0.0.1:59219/" + next });
    },
  };
  win.history = {
    length: 1,
    state: null,
    pushState() { historyCalls.push("pushState"); },
    replaceState() { historyCalls.push("replaceState"); },
    back() {},
    forward() {},
    go() {},
  };
  win.__listenerTypes = function () { return Array.from(listeners.keys()); };
  win.__historyCalls = historyCalls;
  if (opts.inject !== false) {
    win.AGENT_CLUSTER_API = "/plugins/agent-cluster";
    win.AGENT_CLUSTER_TOKEN = "test-token";
  }
  return win;
}

function bootPanel(options) {
  const opts = options || {};
  const panelCode = opts.source || source;
  const win = createPanelWindow(opts);
  // `new Option(...)` 是浏览器全局构造器（面板源码裸用），VM 上下文需补齐同形实现。
  function Option(text, value) {
    const el = win.document.createElement("option");
    el.textContent = text === undefined || text === null ? "" : String(text);
    if (value !== undefined && value !== null) el.value = String(value);
    return el;
  }
  const contextArgs = { window: win, console, Option };
  if (opts.panelModel !== undefined) contextArgs.__AC_PANEL_MODEL = opts.panelModel;
  const context = vm.createContext(contextArgs);
  vm.runInContext(panelCode, context, { filename: "web/panel.js" });
  assert.ok(win.AgentClusterPanel, "面板挂载入口未注册");
  return { doc: win.document, win, panel: win.AgentClusterPanel };
}

function mountPanel(options) {
  const booted = bootPanel(options);
  const container = booted.doc.createElement("div");
  let dispose = null;
  assert.doesNotThrow(() => {
    dispose = booted.panel.mountDock(container, {});
  }, "mountDock/doRender 不应抛错（null 节点回归）");
  const root = container.firstChild;
  assert.ok(root, "没有挂载出 .ac-root");
  return { ...booted, container, root, dispose };
}

/** 只在测试里注入内部钩子，用于构造 notice 等无法通过 fetch 挂起态触发的状态。 */
function instrumentPanelSource(text) {
  const marker = "  win.AgentClusterPanel = {";
  assert.ok(text.indexOf(marker) >= 0, "找不到面板挂载出口，无法注入测试钩子");
  const hook = "  win.__acTest = { dock: dock, doRender: doRender, render: render, loadState: loadState, openDetail: openDetail, loadDetail: loadDetail, normalizeNodes: normalizeNodes, mergeNodes: mergeNodes, campaignFromPayload: campaignFromPayload, projectCampaign: projectCampaign, projectNode: projectNode, permissionBadge: permissionBadge, nodePermissionBadge: nodePermissionBadge, campaignPermissionView: campaignPermissionView, nodePermissionView: nodePermissionView, normalizePermissionValue: normalizePermissionValue, permissionOverviewRow: permissionOverviewRow, renderDetailHead: renderDetailHead, renderOverview: renderOverview, renderNodeRow: renderNodeRow, renderNodeCard: renderNodeCard, renderInspector: renderInspector, renderBudgetSection: renderBudgetSection, renderBudgetForm: renderBudgetForm, renderBlockedBanner: renderBlockedBanner, renderCampaignCard: renderCampaignCard, renderHierarchyTab: renderHierarchyTab, renderAutonomySection: renderAutonomySection, renderSupervisorCard: renderSupervisorCard, renderProjectOwnerSection: renderProjectOwnerSection, renderDutySection: renderDutySection, renderDeliveredSection: renderDeliveredSection, renderProjectOwnerCard: renderProjectOwnerCard, renderEconomyBlock: renderEconomyBlock, renderStats: renderStats, campaignDelivery: campaignDelivery, campaignProjectOwnerOf: campaignProjectOwnerOf, projectOwnerWorkspaces: projectOwnerWorkspaces, p0Signal: p0Signal, p0Dot: p0Dot, dutyItems: dutyItems, treeOpenForSave: treeOpenForSave, treeOpenFromParsed: treeOpenFromParsed, campaignBlockedView: campaignBlockedView, nodeModeBadge: nodeModeBadge, observedSubagentArray: observedSubagentArray, reportCountsOf: reportCountsOf, runnerLabel: runnerLabel, renderInstancePanel: renderInstancePanel, supervisorShortText: supervisorShortText, supervisorGroupLabel: supervisorGroupLabel, formatModelValue: formatModelValue, constraintReadOnly: constraintReadOnly, submitConstraintForm: submitConstraintForm, acceptanceText: acceptanceText, openConstraintForm: openConstraintForm, summarizeCampaigns: summarizeCampaigns, clusterOverview: clusterOverview, clusterDistribution: clusterDistribution, campaignNeedsMe: campaignNeedsMe, campaignTopologyKey: campaignTopologyKey, campaignPermissionKey: campaignPermissionKey, renderClusterOverview: renderClusterOverview, renderListToolbar: renderListToolbar, filteredCampaigns: filteredCampaigns, renderCampaignCard: renderCampaignCard, hasDisplayFilters: hasDisplayFilters, clearDisplayFilters: clearDisplayFilters, toggleNeedsMe: toggleNeedsMe, attentionLoadedCount: attentionLoadedCount, attentionEntryCount: attentionEntryCount, renderModelRow: renderModelRow, visibleSupervisorGroups: visibleSupervisorGroups, supervisorIsArchived: supervisorIsArchived, archivedSupervisorCount: archivedSupervisorCount, campaignPassesArchiveFilter: campaignPassesArchiveFilter, archiveFilteredCampaigns: archiveFilteredCampaigns, supervisorArchiveTable: supervisorArchiveTable, setSupervisorArchived: setSupervisorArchived, requestArchiveToggle: requestArchiveToggle, orgW64Css: orgW64Css, orgGroupList: orgGroupList, orgCurrentHash: orgCurrentHash, orgSetHash: orgSetHash, orgResolveGroup: orgResolveGroup, orgStateStatus: orgStateStatus, applyOrgHash: applyOrgHash, onOrgHashChange: onOrgHashChange, orgRestoreFromMemory: orgRestoreFromMemory, orgGroupChooseByKey: orgGroupChooseByKey, orgDirSet: orgDirSet, orgGroupSwitchTab: orgGroupSwitchTab, orgGroupFoldToggle: orgGroupFoldToggle, orgGroupRawTask: orgGroupRawTask, groupTaskToggle: groupTaskToggle, orgLoadedNodesMap: orgLoadedNodesMap, orgEnsureGroupEvidence: orgEnsureGroupEvidence, orgW64Layer: orgW64Layer, orgRenderGroupHead: orgRenderGroupHead, orgRenderGroupLayerS5: orgRenderGroupLayerS5, orgRenderGroupLayerS4: orgRenderGroupLayerS4, orgRenderGroupLayerS3: orgRenderGroupLayerS3, orgRenderGroupLayerS3Evidence: orgRenderGroupLayerS3Evidence, orgRenderGroupLayerS2: orgRenderGroupLayerS2, orgRenderGroupNode: orgRenderGroupNode, orgRenderGroupLayerS1: orgRenderGroupLayerS1, orgRenderGroupLayerComms: orgRenderGroupLayerComms, orgRenderGroupLayerBase: orgRenderGroupLayerBase, orgRenderDirArchivedCard: orgRenderDirArchivedCard, sessionLink: sessionLink, jumpToSession: jumpToSession, revealSessionRow: revealSessionRow };\n";
  return text.replace(marker, hook + marker);
}

describe("真实渲染：doRender 对 null 渲染节点的防御（W9 白屏回归）", () => {
  test("无 notice + API/TOKEN 已注入：.ac-root 只有 body 工作台，旧抬头/页签已移除，且不出现 notice/banner", () => {
    const { root, dispose } = mountPanel();
    assert.equal(root.className, "ac-root");
    assert.equal(root.querySelector(".ac-head"), null, "旧抬头必须删除");
    assert.equal(root.querySelector(".ac-tabbar"), null, "旧一级页签必须删除");
    assert.ok(root.querySelector(".ac-body"), "缺少 .ac-body");
    assert.ok(root.querySelector('[data-field="workbench"]'), "缺少项目工作台");
    assert.equal(root.querySelector(".ac-notice"), null);
    assert.equal(root.querySelector(".ac-banner"), null);
    dispose();
  });

  test("有 notice 时出现 .ac-notice；置空后消失且骨架仍在", () => {
    const { win, root, dispose } = mountPanel({ source: instrumentPanelSource(source) });
    const hook = win.__acTest;
    hook.dock.notice = { text: "已保存模型覆盖", tone: "ok" };
    hook.render();
    const notice = root.querySelector(".ac-notice");
    assert.ok(notice, "有 notice 时应渲染 .ac-notice");
    assert.match(notice.textContent, /已保存模型覆盖/);
    hook.dock.notice = null;
    hook.render();
    assert.equal(root.querySelector(".ac-notice"), null);
    assert.equal(root.querySelector(".ac-head"), null);
    assert.equal(root.querySelector(".ac-tabbar"), null);
    assert.ok(root.querySelector(".ac-body"));
    dispose();
  });

  test("模拟 renderNotice 恒返回 null：挂载与重渲都不崩，骨架完整", () => {
    const forced = source.replace("    if (!dock.notice) return null;", "    return null;");
    assert.notEqual(forced, source, "未能改写 renderNotice，测试前提失效");
    const { win, root, dispose } = mountPanel({ source: instrumentPanelSource(forced) });
    win.__acTest.render();
    assert.equal(root.querySelector(".ac-head"), null);
    assert.equal(root.querySelector(".ac-tabbar"), null);
    assert.ok(root.querySelector(".ac-body"));
    assert.equal(root.querySelector(".ac-notice"), null);
    dispose();
  });

  test("注入缺失：renderInjectionWarning 出现 banner，后续骨架不被吞", () => {
    const { root, dispose } = mountPanel({ inject: false });
    const banner = root.querySelector(".ac-banner");
    assert.ok(banner, "注入缺失时应渲染警告 banner");
    assert.match(banner.textContent, /客户端注入缺失/);
    assert.match(banner.textContent, /AGENT_CLUSTER_API/);
    assert.match(banner.textContent, /AGENT_CLUSTER_TOKEN/);
    assert.equal(root.querySelector(".ac-head"), null);
    assert.equal(root.querySelector(".ac-tabbar"), null);
    assert.ok(root.querySelector(".ac-body"));
    dispose();
  });

  test("源码契约：项目工作台/资源/价值观经 appendIf 判空，直接 appendChild(render*) 只允许恒定返回节点的渲染器", () => {
    assert.match(source, /function appendIf\(parent, child\)/);
    assert.match(source, /if \(parent && child\) parent\.appendChild\(child\)/);
    // 骨架、项目工作台、资源与价值观页都经 appendIf；旧组织页已撤，不再要求 renderProjectOwnerOrgPage。
    assert.match(source, /appendIf\(root, renderNotice\(\)\)/);
    assert.match(source, /appendIf\(root, renderInjectionWarning\(\)\)/);
    assert.match(source, /appendIf\(body, renderWorkbench\(\)\)/);
    assert.match(source, /appendIf\(body, renderValuesPage\(\)\)/);
    // W69：完整案头只在待决策（renderDecisionsPage 内经 inner 挂载）；旧统计/技术细节经 appendIf 进诊断页折叠块。
    assert.match(source, /appendIf\(inner, renderAttention\(\)\)/);
    assert.match(source, /appendIf\(box, renderStats\(\)\)/);
    assert.match(source, /appendIf\(body, renderResources\(\)\)/);
    // 只允许恒定返回节点的渲染器直连：案头决策入口与历史行。
    // 其它 render* 直连 appendChild 视为破坏判空契约；旧组织页渲染器已删除。
    const direct = new Set();
    source.replace(/\.appendChild\((render[A-Za-z0-9_]+)\(/g, (match, name) => {
      direct.add(name);
      return match;
    });
    assert.deepEqual([...direct].sort(), ["renderDeskGoDecisions", "renderEndedProjectOwnerRow"]);
    assert.doesNotMatch(source, /function renderProjectSection\(/, "旧平铺项目段已删除，默认路径不保留");
    assert.match(source, /function renderProjectCard\(/);
    assert.match(source, /function renderProjectDetail\(/);
  });
});

// ---------- 数据加载回归：PM 没有 attentionBreakdown / state 缺 manuals（W10 P0） ----------
async function flushMicrotasks() {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function statePayload(options) {
  const opts = options || {};
  const payload = {
    campaigns: [
      {
        summary: {
          id: "c-running",
          status: "running",
          units: "1/2",
          objective: "接入 collector",
          pendingApprovals: 2,
          openQuestions: 1,
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        detail: {},
      },
      {
        summary: {
          id: "c-done",
          status: "completed",
          units: "2/2",
          objective: "收口",
          pendingApprovals: 5,
          openQuestions: 2,
          updatedAt: "2026-01-02T00:00:00.000Z",
        },
        detail: {},
      },
    ],
  };
  if (opts.manuals !== undefined) payload.manuals = opts.manuals;
  return payload;
}

function stateFetch(payload) {
  const calls = [];
  const fetch = (url) => {
    calls.push(String(url));
    return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(payload)) });
  };
  fetch.calls = calls;
  return fetch;
}

describe("数据加载：PM 没有 attentionBreakdown 时任务页不抛 ReferenceError（W10 回归）", () => {
  test("PM 导出 attentionCount 而无 attentionBreakdown：任务页渲染、actionable 为数字（与列表同口径）", async () => {
    assert.equal(typeof panelModel.attentionCount, "function", "面板模型应导出 attentionCount");
    assert.equal(panelModel.attentionBreakdown, undefined, "PM.attentionBreakdown 一旦存在，本用例前提失效");
    const fetchStub = stateFetch(statePayload({
      manuals: [{ id: "execution", role: "execution", version: "1.0.0", origin: "builtin" }],
    }));
    const { win, root, dispose } = mountPanel({ source: instrumentPanelSource(source), panelModel, fetch: fetchStub });
    await flushMicrotasks();
    const hook = win.__acTest;
    assert.equal(hook.dock.listLoading, false);
    assert.equal(hook.dock.listError, null, "loadState 不应因 ReferenceError 失败：" + String(hook.dock.listError));
    assert.equal(hook.dock.quietError, null);
    assert.ok(hook.dock.list, "dock.list 未建立");
    assert.equal(hook.dock.list.campaigns.length, 2);
    assert.equal(typeof hook.dock.list.attention.actionable, "number");
    assert.equal(hook.dock.list.attention.actionable, 3, "应为 2 待审批 + 1 待回答（终态不计）");
    // 0045 S1：默认项目工作台；旧组织页已撤，不把无归属任务重新组回组织。
    assert.equal(hook.dock.view, "projects");
    assert.doesNotThrow(() => hook.render(), "项目工作台重渲不应抛错");
    const body = root.querySelector(".ac-body");
    assert.ok(body, "缺少 .ac-body");
    assert.ok(body.querySelector('[data-field="workbench"]'), "默认应渲染项目工作台");
    assert.ok(hook.dock.list.campaigns.some((c) => String(c.objective || "").includes("接入 collector")), "原始任务数据仍保留，不能因模板切换丢失");
    const manualsCalls = fetchStub.calls.filter((call) => /\/api\/manuals$/.test(call));
    assert.equal(manualsCalls.length, 0, "data.manuals 存在时不应再补拉 /api/manuals");
    assert.equal(hook.dock.manualCatalog.length, 1);
    dispose();
  });

  test("data.manuals 缺失：任务页仍正常，且只补拉一次 /api/manuals", async () => {
    const fetchStub = stateFetch(statePayload());
    const { win, root, dispose } = mountPanel({ source: instrumentPanelSource(source), panelModel, fetch: fetchStub });
    await flushMicrotasks();
    const hook = win.__acTest;
    assert.equal(hook.dock.listError, null);
    assert.equal(typeof hook.dock.list.attention.actionable, "number");
    assert.equal(hook.dock.list.attention.actionable, 3);
    assert.equal(hook.dock.view, "projects");
    hook.render();
    const body = root.querySelector(".ac-body");
    assert.ok(body, "缺少 .ac-body");
    assert.ok(body.querySelector('[data-field="workbench"]'), "默认应渲染项目工作台");
    assert.ok(hook.dock.list.campaigns.some((c) => String(c.objective || "").includes("接入 collector")), "原始任务数据仍保留");
    const manualsCalls = fetchStub.calls.filter((call) => /\/api\/manuals$/.test(call));
    assert.equal(manualsCalls.length, 1, "缺 manuals 时应补拉一次 /api/manuals");
    assert.match(manualsCalls[0], /\/api\/manuals$/);
    assert.equal(hook.dock.manualCatalogRequested, true);
    dispose();
  });

  test("PM 缺失（源码兜底分支）：attention.actionable 退回 campaign 计数，仍不抛错", async () => {
    const fetchStub = stateFetch(statePayload({ manuals: [] }));
    const { win, root, dispose } = mountPanel({ source: instrumentPanelSource(source), fetch: fetchStub });
    await flushMicrotasks();
    const hook = win.__acTest;
    assert.equal(hook.dock.listError, null);
    assert.equal(typeof hook.dock.list.attention.actionable, "number");
    assert.equal(hook.dock.list.attention.actionable, 1, "兜底计数按「有可操作项的 campaign 数」");
    assert.doesNotThrow(() => hook.render());
    assert.ok(root.querySelector(".ac-body"));
    dispose();
  });
});

// ---------- 裸 campaign 投影 / 运行器标签（desktop 85dd71c P0 回归） ----------
describe("campaignFromPayload：/api/state 的裸 campaign 列表", () => {
  test("data 自身含 id + status 字符串时直接作为 summary 投影", () => {
    const { win } = bootPanel({ source: instrumentPanelSource(source), panelModel });
    const bare = {
      id: "c-bare",
      status: "running",
      units: "1/2",
      objective: "直接投影",
      pendingApprovals: 2,
      openQuestions: 1,
    };
    const projected = win.__acTest.campaignFromPayload(bare);
    assert.ok(projected, "裸 campaign 不应被投影成 null");
    assert.equal(projected.id, "c-bare");
    assert.equal(projected.status, "running");
    assert.equal(projected.units, "1/2");
    assert.equal(projected.acceptedUnits, 1);
    assert.equal(projected.totalUnits, 2);
  });

  test("{campaigns:[裸 campaign]} 与显式 fallback 都能投影", () => {
    const { win } = bootPanel({ source: instrumentPanelSource(source), panelModel });
    const bare = { id: "c-list", status: "awaiting-human", units: "0/1", objective: "列表形态" };
    const fromList = win.__acTest.campaignFromPayload({ campaigns: [bare] });
    assert.ok(fromList);
    assert.equal(fromList.id, "c-list");
    const fromFallback = win.__acTest.campaignFromPayload({ ok: false }, bare);
    assert.ok(fromFallback);
    assert.equal(fromFallback.id, "c-list");
  });

  test("summary/detail 合并保留 questions/reports/deferredUnits/approvals/grants", () => {
    const { win } = bootPanel({ source: instrumentPanelSource(source), panelModel });
    const projected = win.__acTest.campaignFromPayload({
      summary: { id: "c-detail", status: "awaiting-human", units: "0/2" },
      detail: {
        questions: [{ id: "q1", status: "open", text: "继续？" }],
        reports: [{ id: "r1" }],
        deferredUnits: ["u1"],
        approvals: [{ id: "a1" }],
        grants: [{ id: "g1" }],
      },
    });
    assert.ok(projected);
    assert.equal(projected.questions.length, 1);
    assert.equal(projected.reports.length, 1);
    assert.deepEqual(projected.deferredUnits, ["u1"]);
    assert.deepEqual(projected.deferred, ["u1"]);
    assert.equal(projected.approvalRequests.length, 1);
    assert.equal(projected.grants.length, 1);
    assert.equal(projected.approvals.length, 2, "approvals 是待审批 + 已授权 grant 的合并视图");
  });

  test("非 campaign 载荷返回 null，不伪造 id/status", () => {
    const { win } = bootPanel({ source: instrumentPanelSource(source), panelModel });
    const project = win.__acTest.campaignFromPayload;
    assert.equal(project(null), null);
    assert.equal(project(undefined), null);
    assert.equal(project({ ok: true }), null);
    assert.equal(project([]), null);
    assert.equal(project({ id: "c1" }), null);
    assert.equal(project({ status: "running" }), null);
  });
});

describe("loadState：state 响应为裸 campaign 数组时列表/待决策非 0", () => {
  test("campaigns 元素没有 summary/campaign 包装也能展示并计数", async () => {
    const fetchStub = stateFetch({
      campaigns: [
        {
          id: "c-bare",
          status: "running",
          units: "1/2",
          objective: "裸 campaign 投影",
          pendingApprovals: 2,
          openQuestions: 1,
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      manuals: [],
    });
    const { win, root, dispose } = mountPanel({ source: instrumentPanelSource(source), panelModel, fetch: fetchStub });
    await flushMicrotasks();
    const hook = win.__acTest;
    assert.equal(hook.dock.listError, null, "loadState 失败：" + String(hook.dock.listError));
    assert.ok(hook.dock.list, "dock.list 未建立");
    assert.equal(hook.dock.list.campaigns.length, 1, "裸 campaign 列表不应为空");
    assert.equal(hook.dock.list.campaigns[0].id, "c-bare");
    assert.equal(hook.dock.list.attention.actionable, 3, "应为 2 待审批 + 1 待回答");
    // 0045 S1：默认项目工作台；裸 campaign 仍在状态中，由服务端 workbench 投影成工作卡。
    assert.equal(hook.dock.view, "projects");
    hook.render();
    const body = root.querySelector(".ac-body");
    assert.ok(body, "缺少 .ac-body");
    assert.ok(body.querySelector('[data-field="workbench"]'), "默认应渲染项目工作台");
    assert.ok(hook.dock.list.campaigns.some((c) => c.id === "c-bare"), "裸 campaign 投影后仍留在状态中");
    dispose();
  });
});

describe("资源页运行器：对象必须格式化为可读文本", () => {
  test("provider/model、label、字符串、统计摘要与非标量兜底", () => {
    const { win } = bootPanel({ source: instrumentPanelSource(source), panelModel });
    const runnerLabel = win.__acTest.runnerLabel;
    assert.equal(runnerLabel(null), "—");
    assert.equal(runnerLabel("stdio"), "stdio");
    assert.equal(runnerLabel({ provider: "deepseek", model: "v4" }), "deepseek/v4");
    assert.equal(runnerLabel({ label: "本地执行器", provider: "deepseek", model: "v4" }), "本地执行器");
    const stats = runnerLabel({ events: 3, children: 1, root: "root-1", threw: 0 });
    assert.match(stats, /事件 3/);
    assert.match(stats, /子代理 1/);
    assert.match(stats, /根会话 root-1/);
    assert.doesNotMatch(stats, /异常/);
    const fallback = runnerLabel({ foo: { bar: 1 }, baz: [1, 2] });
    assert.doesNotMatch(fallback, /\[object Object\]/);
    assert.match(fallback, /执行器/);
  });

  test("renderInstancePanel 渲染对象运行器时不出现 [object Object]", () => {
    const { win } = bootPanel({ source: instrumentPanelSource(source), panelModel });
    const hook = win.__acTest;
    hook.dock.list = { runner: { provider: "deepseek", model: "v4.1" }, campaigns: [], queue: [] };
    const panel = hook.renderInstancePanel();
    assert.match(panel.textContent, /deepseek\/v4\.1/);
    assert.doesNotMatch(panel.textContent, /\[object Object\]/);
  });
});

function detailResponse(payload) {
  return Promise.resolve({
    ok: true,
    status: 200,
    text: () => Promise.resolve(JSON.stringify(payload)),
    json: () => Promise.resolve(payload),
  });
}

function detailFetch() {
  const firstNodes = [
    { id: "u1", kind: "unit", title: "节点一", status: "completed", deps: ["dep-a"], attempts: 1, result: { summary: "ok" } },
    { id: "u2", kind: "unit", title: "节点二", status: "failed", deps: ["u1"], attempts: 2, error: "boom" },
  ];
  const nextNodes = [
    { id: "u2", kind: "unit", title: "节点二（更新）", status: "completed", deps: ["u1"], attempts: 3, result: { summary: "fixed" } },
    { id: "u3", kind: "verify", title: "节点三", status: "pending", deps: ["u1", "u2"] },
  ];
  const campaign = {
    id: "c-detail",
    status: "blocked",
    objective: "详情页回归",
    stage: "S1",
    topology: "single",
    units: [{ id: "u1", nodeId: "u1", status: "accepted" }],
    verification: { reasons: ["机器检查未通过"] },
  };
  const calls = [];
  const fetch = (url) => {
    const text = String(url);
    calls.push(text);
    if (text.includes("/api/campaign")) {
      const matched = /[?&]offset=(\d+)/.exec(text);
      const offset = matched ? Number(matched[1]) : 0;
      return detailResponse({
        ok: true,
        campaign,
        nodes: offset > 0 ? nextNodes : firstNodes,
        page: { offset, limit: 2, total: 3 },
        constraints: [],
        approvals: [],
        events: [],
        ledger: [],
      });
    }
    if (text.includes("/api/constraints")) return detailResponse({ ok: true, constraintState: null, constraints: [] });
    if (text.includes("/api/revisions")) return detailResponse({ ok: true, revisions: [] });
    if (text.includes("/api/state")) {
      return detailResponse({ ok: true, campaigns: [], queue: [], usage: {}, settings: {}, workspaces: [] });
    }
    return detailResponse({ ok: true });
  };
  fetch.calls = calls;
  return fetch;
}

describe("详情数据路径（W12 回归）", () => {
  test("loadDetail 不再抛 normalizeNodes/mergeNodes ReferenceError，节点页签渲染且验收分母为 1/1", async () => {
    const fetchStub = detailFetch();
    const { win, root, dispose } = mountPanel({ source: instrumentPanelSource(source), panelModel, fetch: fetchStub });
    const hook = win.__acTest;
    hook.dock.advanced = true; // 约束编辑属技术细节
    hook.openDetail("c-detail");
    await flushMicrotasks();

    assert.equal(hook.dock.detailError, null, "loadDetail 失败：" + String(hook.dock.detailError));
    assert.equal(hook.dock.nodes.length, 2);
    assert.deepEqual(Array.from(hook.dock.nodes, (node) => node.id), ["u1", "u2"]);
    assert.deepEqual(Array.from(hook.dock.nodes[0].deps), ["dep-a"], "normalizeNode 应保留 deps");
    assert.equal(hook.dock.detail.campaign.units, "1/1", "campaign.units 必须是 accepted/total 字符串");

    hook.dock.detailTab = "overview";
    hook.render();
    assert.match(root.textContent, /验收分母1\/1/);
    assert.doesNotMatch(root.textContent, /验收分母0/);

    hook.dock.detailTab = "nodes";
    hook.render();
    assert.match(root.textContent, /节点一/);
    assert.match(root.textContent, /节点二/);
    assert.equal(hook.dock.detailError, null);
    dispose();
  });

  test("append 加载按 id 合并：已有节点被覆盖、新节点追加、不重复", async () => {
    const fetchStub = detailFetch();
    const { win, dispose } = mountPanel({ source: instrumentPanelSource(source), panelModel, fetch: fetchStub });
    const hook = win.__acTest;
    hook.openDetail("c-detail");
    await flushMicrotasks();
    hook.loadDetail("c-detail", { append: true });
    await flushMicrotasks();

    assert.equal(hook.dock.detailError, null, "append 失败：" + String(hook.dock.detailError));
    assert.deepEqual(Array.from(hook.dock.nodes, (node) => node.id), ["u1", "u2", "u3"]);
    const u2s = hook.dock.nodes.filter((node) => node.id === "u2");
    assert.equal(u2s.length, 1, "同一 id 不能出现两份");
    assert.equal(u2s[0].title, "节点二（更新）", "已有位置应由新数据覆盖");
    assert.equal(u2s[0].status, "completed");
    assert.deepEqual(Array.from(hook.dock.nodes[2].deps), ["u1", "u2"], "新节点字段不能丢");
    assert.ok(fetchStub.calls.some((url) => /offset=2/.test(url)), "append 应以已加载数量为 offset");
    dispose();
  });
});

// ---------- 待决策交互：批准单击提交 / 回答不再依赖 dock.detail（桌面 6cffc68 回归） ----------
function clickButton(root, label) {
  const button = root.querySelectorAll("button").find((item) => item.textContent === label);
  assert.ok(button, "找不到按钮：" + label);
  const listeners = button.listeners.get("click") || [];
  assert.ok(listeners.length, "按钮没有 click 监听：" + label);
  listeners[0]({ preventDefault() {}, stopPropagation() {} });
  return button;
}

function attentionCampaign() {
  return {
    id: "c-pending",
    status: "blocked",
    objective: "待决策交互回归",
    workspace: { path: "/tmp/pending" },
    risk: "r2",
    terminal: false,
    pendingApprovals: 1,
    openQuestions: 1,
    approvals: [
      {
        requestId: "req-1",
        state: "pending",
        actionable: true,
        action: "write",
        scope: { writeScope: ["src"] },
        risk: "r2",
        requestedAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2026-01-01T01:00:00.000Z",
      },
    ],
    questions: [
      {
        id: "q-1",
        actionable: true,
        state: "pending",
        stateLabel: "待回答",
        kind: "question",
        text: "选 A 还是 B",
        optionViews: [{ label: "选 A", value: "a", effect: "approve" }],
      },
    ],
  };
}

function interactionFetch() {
  const calls = [];
  const fetch = (url, init) => {
    calls.push({ url: String(url), init: init || {} });
    let payload = { ok: true };
    if (/\/api\/state/.test(String(url))) {
      payload = { ok: true, campaigns: [], queue: [], usage: {}, settings: {}, workspaces: [] };
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify(payload)),
    });
  };
  fetch.calls = calls;
  return fetch;
}

function mountAttention(fetchStub, campaign = attentionCampaign()) {
  const mounted = mountPanel({ source: instrumentPanelSource(source), panelModel, fetch: fetchStub });
  const hook = mounted.win.__acTest;
  hook.dock.list = { campaigns: [campaign], queue: [], attention: { actionable: 2 } };
  hook.dock.attention = {
    items: [{ campaign, error: null }],
    loading: false,
    error: null,
    loadedAt: Date.now(),
  };
  hook.dock.detail = null;
  hook.dock.view = "attention";
  hook.render();
  return mounted;
}

describe("待决策交互（6cffc68 回归）", () => {
  test("单击「批准当前范围」直接 POST /api/approve，不再有确认态", async () => {
    const fetchStub = interactionFetch();
    const { root, dispose } = mountAttention(fetchStub);

    assert.equal(root.textContent.includes("确认批准？"), false, "单击批准不应再进入确认态");
    clickButton(root, "批准当前范围");
    assert.match(root.textContent, /提交中…/, "提交中应立刻进入防重态");
    await flushMicrotasks();

    const approve = fetchStub.calls.filter((call) => /\/api\/approve$/.test(call.url));
    assert.equal(approve.length, 1, "单击一次必须且只发一次 /api/approve");
    assert.equal(approve[0].init.method, "POST");
    assert.deepEqual(JSON.parse(approve[0].init.body), { id: "c-pending" });
    dispose();
  });

  test("无 dock.detail 时，问题卡点击选项仍按传入 campaign POST /api/answer", async () => {
    const fetchStub = interactionFetch();
    const { win, root, dispose } = mountAttention(fetchStub);
    assert.equal(win.__acTest.dock.detail, null, "前提：dock.detail 为空");

    clickButton(root, "选 A");
    await flushMicrotasks();

    const answer = fetchStub.calls.filter((call) => /\/api\/answer$/.test(call.url));
    assert.equal(answer.length, 1, "回答应发出 /api/answer");
    assert.equal(answer[0].init.method, "POST");
    assert.deepEqual(JSON.parse(answer[0].init.body), {
      id: "c-pending",
      questionId: "q-1",
      answer: "a",
      by: "human",
    });
    dispose();
  });

  test("旧版问题选项缺少 effect：不渲染可点选项，提示回项目负责人会话", async () => {
    const legacy = attentionCampaign();
    legacy.supervisor = { sessionId: "owner-legacy" };
    legacy.questions = [{
      ...legacy.questions[0],
      options: ["批准", "放弃"],
      optionViews: [
        { label: "批准", value: "批准", effect: null },
        { label: "放弃", value: "放弃", effect: null },
      ],
      legacyOptions: true,
    }];
    const fetchStub = interactionFetch();
    const { root, dispose } = mountAttention(fetchStub, legacy);
    assert.match(root.textContent, /旧版本创建/);
    assert.match(root.textContent, /不能在本面板直接回答/);
    const labels = root.querySelectorAll(".ac-question")
      .flatMap((card) => card.querySelectorAll("button").map((button) => button.textContent));
    assert.equal(labels.includes("批准"), false, "无 effect 的旧选项不得渲染成可点击按钮");
    assert.equal(labels.includes("放弃"), false);
    assert.ok(labels.includes("回到项目负责人会话"), "有负责人会话时提供返回入口");
    assert.equal(fetchStub.calls.some((call) => /\/api\/answer$/.test(call.url)), false);
    dispose();

    const noOwner = { ...legacy, supervisor: undefined, owner: undefined };
    const second = mountAttention(interactionFetch(), noOwner);
    const secondLabels = second.root.querySelectorAll(".ac-question")
      .flatMap((card) => card.querySelectorAll("button").map((button) => button.textContent));
    assert.equal(secondLabels.includes("回到项目负责人会话"), false, "无负责人会话时不伪造跳转入口");
    second.dispose();

    const flatOwner = { ...legacy, supervisor: undefined, owner: "owner-flat" };
    const third = mountAttention(interactionFetch(), flatOwner);
    const thirdLabels = third.root.querySelectorAll(".ac-question")
      .flatMap((card) => card.querySelectorAll("button").map((button) => button.textContent));
    assert.ok(thirdLabels.includes("回到项目负责人会话"), "扁平字符串 owner 也要能回到负责人会话");
    third.dispose();
  });

  test("已批准/已回答的空壳不再计入待决策 n（点击后必须消失）", () => {
    const { win, dispose } = mountPanel({ source: instrumentPanelSource(source), panelModel });
    const hook = win.__acTest;
    hook.dock.attention = {
      loadedAt: Date.now(),
      items: [
        { campaign: { approvals: [{ actionable: false }], questions: [] }, error: null },
        { campaign: { approvals: [], questions: [{ actionable: true }] }, error: null },
      ],
    };
    assert.equal(hook.attentionEntryCount(hook.dock.attention.items[0]), 0, "无可操作项应计 0");
    assert.equal(hook.attentionEntryCount(hook.dock.attention.items[1]), 1, "可回答问题应计 1");
    assert.equal(hook.attentionLoadedCount(), 1, "n 只应统计可操作项，不能把空壳算进去");
    dispose();
  });
});

// ---------- W14：入口从「左下角 Seat + 右栏页签」迁到「左上角列表行 + 主区整页」 ----------

function mountPagePanel(options) {
  const booted = bootPanel(options);
  const container = booted.doc.createElement("div");
  let dispose = null;
  assert.doesNotThrow(() => {
    dispose = booted.panel.mountDock(container, { page: true });
  }, "page 模式 mountDock 不应抛错");
  const root = container.firstChild;
  assert.ok(root, "没有挂载出 .ac-root");
  return { ...booted, container, root, dispose };
}

describe("W14 入口迁移：左上角列表行（sidebar.panellist）+ 主区页面（main）", () => {
  const template = readFileSync(new URL("../lib/client.template.js", import.meta.url), "utf8");

  test("注册为配对的 sidebar.panellist 行与 main 页，不再占用左下角 Seat 与右栏页签", () => {
    assert.match(template, /slots\.inject\("main"/);
    assert.match(template, /slots\.inject\("sidebar\.panellist"/);
    assert.match(template, /name: "main", key: ENTRY_ID/);
    assert.match(template, /name: "sidebar\.panellist",/);
    assert.match(template, /id: ENTRY_ID/);
    assert.match(template, /order: 40/);
    assert.doesNotMatch(template, /sidebar\.footer\.action/);
    assert.doesNotMatch(template, /sidebar\.right\.pane\.tab/);
    assert.doesNotMatch(template, /mountSeatUI/);
    assert.doesNotMatch(template, /openTab\(/);
  });

  test("整页挂载/卸载走 effect，图标内联（16px SVG）无外链，构建占位符顺序不变", () => {
    assert.match(template, /mountDock\(ref\.current, \{ page: true \}\)/);
    assert.match(template, /ctx\.effect\(install/);
    assert.match(template, /apply\.inject = \["slots"\]/);
    assert.match(template, /viewBox: "0 0 16 16"/);
    assert.doesNotMatch(template, /<img|<svg[^>]*src|\.svg["'`;)]/);
    const modelAt = template.indexOf("/*__PANEL_MODEL_JS__*/");
    const panelAt = template.indexOf("/*__PANEL_JS__*/");
    assert.ok(modelAt >= 0 && panelAt > modelAt, "构建占位符缺失或顺序错误");
  });

  test("page 模式骨架与整页 CSS 约束都在面板源码里", () => {
    assert.match(source, /function pageMode\(\)/);
    assert.doesNotMatch(source, /function renderPageBar\(\)|function renderHead\(\)|function renderTabs\(\)/, "0045：旧抬头/页签 helper 已删除");
    assert.doesNotMatch(source, /只管理项目负责人：组织架构|只管理项目负责人：组织架构 · 对话入口 · 待决策选项/);
    assert.match(source, /\.ac-root-page\{width:100%;max-width:1200px;margin:0 auto;height:100%;box-sizing:border-box;overflow:auto;padding:20px\}/);
    assert.match(source, /\.ac-page-bar\{position:sticky;top:0/);
    assert.match(source, /ac-supervisor-card/);
    assert.match(source, /setAttribute\("data-field", "current-task"\)/);
    assert.match(source, /function renderCurrentTaskBar\(campaign\)/);
    assert.match(source, /String\(sup\.sessionId\)\.slice\(-8\)/);
    assert.doesNotMatch(source, /String\(sup\.sessionId\)\.slice\(0, 8\)/, "项目负责人标签不得再取前缀（session- 前缀完全相同）");
    assert.match(source, /@media \(max-width:640px\)/);
    assert.match(source, /var filter = dock\.supervisorFilter \|\| "all"/);
  });
});

describe("整页模式（实时渲染）：多任务并行先选项目负责人、再选任务", () => {



});

// ---------- 桌面隔离验证回归：项目负责人短标签 / 窄屏 box-sizing / 终态约束 / 默认模型 ----------
function inspectorValue(root, key) {
  const row = root.querySelectorAll(".ac-inspector-row").find((item) => {
    const label = item.querySelector(".ac-inspector-key");
    return label && label.textContent === key;
  });
  assert.ok(row, "找不到信息行：" + key);
  return row.querySelector(".ac-inspector-val").textContent;
}

function constraintSubmitButton(root) {
  return root.querySelectorAll("button").find((item) => item.textContent === "提交约束");
}

describe("项目负责人短标签取 sessionId 末 8 位（桌面回归）", () => {
});

describe("整页窄屏不溢出（480 / 343 回归）", () => {
  test("root 用 border-box，page-bar 可收缩换行，窄屏 select 宽度受容器约束", () => {
    assert.match(source, /\.ac-root-page\{[^}]*box-sizing:border-box/, ".ac-root-page 必须 box-sizing:border-box（content-box + padding 会超出视口）");
    assert.match(source, /\.ac-root-page\{[^}]*padding:20px/, "桌面 padding 保留 20px");
    assert.match(source, /\.ac-root-page\{padding:12px\}/, "窄屏 padding 保留 12px");
    assert.match(source, /\.ac-page-bar\{[^}]*max-width:100%;min-width:0/, "page-bar 必须 max-width:100% + min-width:0");
    assert.match(source, /\.ac-page-bar\{[^}]*flex-wrap:wrap/, "page-bar 必须允许换行");
    assert.match(source, /\.ac-page-tools\{[^}]*min-width:0;max-width:100%\}/, "page-tools 必须可收缩");
    assert.match(source, /\.ac-page-select\{max-width:220px;min-width:0\}/, "page-select 必须 min-width:0 才能收缩");
    assert.match(source, /\.ac-page-tools \.ac-btn\{max-width:100%\}/, "page-bar 按钮不得超宽");
    assert.match(source, /@media \(max-width:640px\)\{/);
    assert.match(source, /\.ac-page-select\{max-width:none;min-width:0;width:100%;flex:1 1 auto\}/);
  });
});

describe("约束编辑器：completed/cancelled 只读（桌面回归）", () => {
  async function mountTerminalDetail(options) {
    const fetchStub = detailFetch();
    const { win, root, dispose } = mountPanel({ source: instrumentPanelSource(source), panelModel, fetch: fetchStub });
    const hook = win.__acTest;
    hook.dock.advanced = true; // 约束编辑属技术细节
    hook.openDetail("c-detail");
    await flushMicrotasks();
    assert.equal(hook.dock.detailError, null, "详情加载失败：" + String(hook.dock.detailError));
    const opts = options || {};
    hook.dock.detail.campaign.status = opts.status || "completed";
    hook.dock.detail.campaign.terminal = opts.terminal !== false;
    hook.dock.detail.constraintState = { revision: "rev-terminal-1", hash: "hash-terminal-1" };
    hook.dock.detailTab = "constraints";
    hook.dock.constraint.action = "add";
    hook.dock.constraint.subtab = "active";
    hook.dock.constraint.text = "终态任务不应再追加约束";
    hook.dock.constraint.error = null;
    hook.render();
    return { win, root, hook, fetchStub, dispose };
  }

  test("status=completed（terminal=true）：提交按钮 disabled，只读说明可见，点击不发 POST", async () => {
    const { root, hook, fetchStub, dispose } = await mountTerminalDetail({ status: "completed", terminal: true });
    const submit = constraintSubmitButton(root);
    assert.ok(submit, "终态任务仍可看到已打开的约束表单（只读）");
    assert.equal(submit.disabled, true, "终态任务的提交按钮必须 disabled");
    assert.match(root.textContent, /约束只读，提交已禁用/);
    assert.equal(hook.constraintReadOnly({ status: "completed", terminal: false }), true, "只带 status=completed 也必须只读");

    const before = fetchStub.calls.filter((url) => String(url).includes("/api/constraints")).length;
    // 模拟绕过 disabled 直接触发 click 监听：服务端请求必须被本地 guard 拦住。
    submit.listeners.get("click")[0]({ preventDefault() {}, stopPropagation() {} });
    await flushMicrotasks();
    const after = fetchStub.calls.filter((url) => String(url).includes("/api/constraints")).length;
    assert.equal(after, before, "终态任务不得发出 /api/constraints 请求");
    assert.match(root.textContent, /任务已结束（completed\/cancelled）：约束只读，提交已禁用/);
    dispose();
  });

  test("status=cancelled（terminal=false）：同样 disabled；running 任务仍可提交", async () => {
    const cancelled = await mountTerminalDetail({ status: "cancelled", terminal: false });
    assert.equal(constraintSubmitButton(cancelled.root).disabled, true, "status=cancelled 必须只读");
    cancelled.dispose();

    const running = await mountTerminalDetail({ status: "running", terminal: false });
    assert.equal(running.hook.constraintReadOnly({ status: "running", terminal: false }), false);
    const submit = constraintSubmitButton(running.root);
    assert.ok(submit, "运行中任务应能看到约束表单");
    assert.equal(submit.disabled, false, "运行中任务不能被误禁用");
    running.dispose();
  });
});

describe("资源页默认模型格式化（桌面回归）", () => {
  function mountModels(options) {
    const opts = options || {};
    const { win, root, dispose } = mountPanel({ source: instrumentPanelSource(source), panelModel: opts.panelModel });
    const hook = win.__acTest;
    hook.dock.advanced = true;
    hook.dock.view = "resources";
    hook.dock.resourcesTab = "models";
    hook.dock.modelsLoading = false;
    hook.dock.modelsError = null;
    hook.dock.models = {
      defaultModel: opts.defaultModel,
      catalog: [],
      sources: ["dsh"],
      errors: [],
      overrides: { models: {} },
    };
    hook.render();
    return { hook, root, dispose };
  }

  test("defaultModel 对象渲染 provider/model，不出现 [object Object]", () => {
    const { hook, root, dispose } = mountModels({
      panelModel,
      defaultModel: { provider: "deepseek-official", model: "deepseek-v4.1-flash", reasoningEffort: "medium" },
    });
    assert.equal(inspectorValue(root, "默认模型"), "deepseek-official/deepseek-v4.1-flash");
    assert.doesNotMatch(root.textContent, /\[object Object\]/);
    assert.equal(hook.formatModelValue({ provider: "p", model: "m", reasoningEffort: "high" }), "p/m", "展示不拼接 reasoningEffort");
    assert.equal(hook.formatModelValue("[object Object]"), "模型未定");
    dispose();
  });

  test("PM 缺失兜底时对象同样格式化（不依赖 panel-model）", () => {
    const { root, dispose } = mountModels({
      panelModel: undefined,
      defaultModel: { provider: "deepseek", model: "v4", reasoningEffort: "low" },
    });
    assert.equal(inspectorValue(root, "默认模型"), "deepseek/v4");
    assert.doesNotMatch(root.textContent, /\[object Object\]/);
    dispose();
  });
});

// ---------- W18b-P 面板回归：验收文本兜底 + 「补充约束」直达表单 ----------
describe("验收标记 acceptanceText（W18b-P 面板回归）", () => {
  test("静态：helper 已定义，renderInspector 两处都经由 acceptanceText，不再直接渲染对象", () => {
    assert.match(source, /function acceptanceText\(acceptance\)/);
    assert.match(source, /function acceptanceScalarText\(value\)/);
    assert.equal((source.match(/acceptanceText\(node\.acceptance\)/g) || []).length, 2, "验收标记两处都必须走 acceptanceText");
    assert.match(source, /infoRow\("验收标记", node\.acceptedAtVersion \|\| acceptanceText\(node\.acceptance\)\)/);
    assert.match(source, /infoRow\("验收", acceptanceText\(node\.acceptance\)\)/);
    assert.doesNotMatch(source, /infoRow\("验收", node\.acceptance\)/, "不得把 acceptance 对象直接塞进 infoRow");
    assert.doesNotMatch(source, /String\(node\.acceptance\)/, "String(对象) 会渲染成 [object Object]");
    assert.doesNotMatch(source, /textContent = [^;]*\bacceptance\b[^;]*;/, "acceptance 不得直接赋给 textContent");
    assert.match(source, /text\.indexOf\("\[object Object\]"\) < 0/, "acceptanceText 必须自带 [object Object] 护栏");
  });

  test("纯函数：null / 字符串 / 布尔 / 状态对象 / 未知对象一律返回可读文本", () => {
    const { win } = bootPanel({ source: instrumentPanelSource(source), panelModel });
    const text = win.__acTest.acceptanceText;
    assert.equal(text(null), "—");
    assert.equal(text(undefined), "—");
    assert.equal(text("已验收"), "已验收");
    assert.equal(text(" [object Object] "), "—", "字符串里的 [object Object] 也不能漏出");
    assert.equal(text(true), "已验收");
    assert.equal(text(false), "未验收");
    assert.equal(text({ status: "accepted" }), "accepted");
    assert.equal(text({ state: "done" }), "done");
    assert.equal(text({ verdict: "pass" }), "pass");
    assert.equal(text({ result: "failed" }), "failed");
    assert.equal(text({ status: { label: "已验收" } }), "已验收", "嵌套状态对象取 label 文案");
    assert.equal(text({ accepted: true }), "已验收");
    assert.equal(text({ accepted: false }), "未验收");
    assert.equal(text({ acceptedAtVersion: "v3 已验收" }), "v3 已验收");
    assert.equal(text({}), "—");
    assert.equal(text({ foo: 1 }), "—", "未知对象不能把 [object Object] 漏出去");
    assert.equal(text(42), "42");
  });

  test("真实渲染：点节点行打开检查器不抛 ReferenceError，验收为对象也可读", async () => {
    const fetchStub = detailFetch();
    const { win, root, dispose } = mountPanel({ source: instrumentPanelSource(source), panelModel, fetch: fetchStub });
    const hook = win.__acTest;
    hook.openDetail("c-detail");
    await flushMicrotasks();
    assert.equal(hook.dock.detailError, null, "详情加载失败：" + String(hook.dock.detailError));
    hook.dock.detailTab = "nodes";
    hook.dock.inspectNode = null;
    hook.dock.nodes[0].acceptance = { status: "accepted", acceptedAtVersion: null };
    hook.render();

    const row = root.querySelectorAll(".ac-row").find((item) => {
      const id = item.querySelector(".ac-mono");
      return id && id.textContent === "u1";
    });
    assert.ok(row, "节点 u1 行未渲染");
    assert.doesNotThrow(() => row.listeners.get("click")[0]({ preventDefault() {}, stopPropagation() {} }));
    assert.equal(hook.dock.inspectNode, "u1", "点击节点行应打开检查器");
    assert.equal(inspectorValue(root, "验收"), "accepted", "对象验收应显示状态文案而不是 [object Object]");
    assert.equal(inspectorValue(root, "验收标记"), "accepted");
    assert.doesNotMatch(root.textContent, /\[object Object\]/);

    hook.dock.nodes[0].acceptance = { accepted: false };
    hook.render();
    assert.equal(inspectorValue(root, "验收"), "未验收");
    hook.dock.nodes[0].acceptance = null;
    hook.render();
    assert.equal(inspectorValue(root, "验收"), "—");
    assert.doesNotMatch(root.textContent, /\[object Object\]/);
    dispose();
  });
});

describe("「补充约束」直达约束表单（W18b-P 面板回归）", () => {
  test("静态：add-constraint 按钮调 openConstraintForm(\"add\", null)", () => {
    assert.match(
      source,
      /controlButton\("add-constraint", "补充约束", "ac-btn-sm", function \(\) \{ openConstraintForm\("add", null\); \}\);/,
      "补充约束必须先开表单，而不是只切页签"
    );
  });

  test("静态：提交/撤回成功后重取约束投影（不能等 F5）", () => {
    assert.match(source, /loadDetail\(campaign\.id, \{ force: true \}\)\.then\(function \(\) \{\s*loadConstraintState\(campaign\.id\);\s*loadRevisions\(campaign\.id\);/, "提交成功后必须同时刷新 constraintState/revisions");
  });

  test("真实渲染：点「补充约束」直接出现表单；缺 revision 时显示错误、禁用提交并自动补一次 loadDetail", async () => {
    const fetchStub = detailFetch();
    const { win, root, dispose } = mountPanel({ source: instrumentPanelSource(source), panelModel, fetch: fetchStub });
    const hook = win.__acTest;
    hook.dock.advanced = true;
    hook.openDetail("c-detail");
    await flushMicrotasks();
    assert.equal(hook.dock.detailError, null, "详情加载失败：" + String(hook.dock.detailError));
    assert.equal(hook.dock.detail.constraintState.revision, undefined, "前提：detailFetch 未返回约束 revision");
    hook.dock.detail.campaign.actionIds = ["add-constraint"];
    hook.dock.detailTab = "overview";
    hook.dock.constraint.action = null;
    hook.render();

    const button = root.querySelectorAll("button").find((item) => item.textContent === "补充约束");
    assert.ok(button, "缺少「补充约束」按钮");
    button.listeners.get("click")[0]({ preventDefault() {}, stopPropagation() {} });
    assert.equal(hook.dock.detailTab, "constraints", "应切到约束页签");
    assert.equal(hook.dock.constraint.action, "add", "应打开新增约束表单");
    assert.ok(root.querySelector("textarea.ac-textarea"), "点击后应直接出现约束表单（正文输入框）");
    assert.match(root.textContent, /缺少约束 revision，正在刷新（GET \/api\/constraints）/, "缺 revision 必须显示明确错误");
    const submit = constraintSubmitButton(root);
    assert.ok(submit, "缺少提交按钮");
    assert.equal(submit.disabled, true, "缺 revision 时提交必须禁用");

    await flushMicrotasks();
    assert.equal(hook.dock.constraint.revisionRefreshFor, "c-detail", "应记录自动刷新防重入标记");
    const campaignCalls = fetchStub.calls.filter((url) => String(url).includes("/api/campaign") && String(url).includes("id=c-detail"));
    assert.equal(campaignCalls.length, 2, "首屏 1 次 + 缺 revision 自动补 1 次，不得循环刷新");
    dispose();
  });
});

describe("W21b 面板回归", () => {
  test("提交/批准后释放焦点并强制刷新（V4 不冻结）", () => {
    assert.match(source, /function releaseFocus\(\)/);
    assert.match(source, /releaseFocus\(\);\s*\n\s*refreshNow\(true\);/);
    assert.match(source, /releaseFocus\(\);\s*\n\s*\/\/ 提交成功后 campaign 详情/);
  });

  test("审批历史按 requestId 去重，保留最新人类 grant（D3）", () => {
    assert.match(source, /function dedupeApprovals\(all\)/);
    assert.match(source, /item\.state === "grant"\) return latestGrant\[key\] === item/);
  });

  test("verify/audit 报告证据单独展示，不把缺失当通过（D2）", () => {
    assert.match(source, /证据（报告）/);
    assert.match(source, /该节点没有回传证据条目；验收不因证据缺失而通过/);
  });

  test("放弃文案改为请求已取消且无写操作（D4）", () => {
    assert.match(source, /请求已取消 · 未执行任何写操作/);
  });
});

// ---------- W27：任务页顶部集群总览 + 拓扑/风险/权限筛选 + 只看需要我 ----------
function clusterSummary(overrides) {
  return Object.assign({
    id: "c-w27",
    objective: "任务",
    status: "running",
    stage: "S1",
    topology: "single",
    risk: "r1",
    permission: "readonly",
    units: "1/1",
    nodes: 1,
    counts: { pending: 0, running: 1, completed: 0, failed: 0 },
    createdAt: Date.now() - 120000,
    updatedAt: Date.now() - 60000,
  }, overrides);
}

function mountClusterList() {
  const { win, root, dispose } = mountPanel({ source: instrumentPanelSource(source), panelModel });
  const hook = win.__acTest;
  hook.dock.list = {
    campaigns: [
      clusterSummary({ id: "c-w27-a", objective: "单机只读", status: "running", stage: "S1", topology: "single", risk: "r1", permission: "readonly" }),
      clusterSummary({ id: "c-w27-b", objective: "等待人类", status: "awaiting-human", stage: "S2", topology: "sharded", risk: "r2", permission: "workspace", openQuestions: 1 }),
      clusterSummary({ id: "c-w27-c", objective: "已完成", status: "completed", stage: "S3", topology: "single", risk: "r3", permission: "full" }),
    ],
  };
  hook.dock.listLoading = false;
  hook.render();
  return { win, root, hook, dispose };
}

function clusterStatValue(overview, key) {
  const cell = overview.querySelectorAll('[data-stat="' + key + '"]')[0];
  assert.ok(cell, "缺少总览计数单元：" + key);
  return cell.querySelector(".ac-overview-stat-value").textContent;
}

function clusterChips(overview, field) {
  const row = overview.querySelectorAll('[data-field="' + field + '"]')[0];
  assert.ok(row, "缺少总览分布行：" + field);
  return row.querySelectorAll(".ac-ov-chip").map((chip) => chip.textContent);
}

function changeFilter(root, field, value) {
  const select = root.querySelectorAll('select[data-field="' + field + '"]')[0];
  assert.ok(select, "缺少筛选下拉：" + field);
  select.value = value;
  const handlers = select.listeners.get("change") || [];
  assert.ok(handlers.length >= 1, "筛选下拉缺少 change 处理器：" + field);
  handlers[0]({ target: select, type: "change" });
}

function cardIds(root) {
  return root.querySelectorAll(".ac-card").map((card) => card.getAttribute("data-campaign"));
}

describe("W27 集群总览与多维筛选", () => {
  test("源码契约：总览条、三维筛选、只看需要我、343px 堆叠 CSS 存在", () => {
    assert.match(source, /setAttribute\("data-field", "cluster-overview"\)/);
    assert.match(source, /overviewDistRow\("cluster-topology", "拓扑"/);
    assert.match(source, /overviewDistRow\("cluster-permission", "权限"/);
    assert.match(source, /overviewDistRow\("cluster-risk", "风险"/);
    assert.match(source, /setAttribute\("data-field", "needs-me"\)/);
    assert.match(source, /\.ac-overview\{[^}]*min-width:0;max-width:100%/);
    assert.match(source, /\.ac-overview-stat\{flex:1 1 100%/);
    assert.match(source, /@media \(max-width:400px\)\{/);
    assert.match(source, /\.ac-toolbar-field\{flex:1 1 100%/);
    assert.match(source, /\.ac-toolbar \.ac-select-filter\{flex:1 1 100%/);
    assert.match(source, /\.ac-card-topology/);
    assert.match(source, /ac-needs-chip/);
    assert.match(source, /function campaignMatchesClusterFilters\(campaign\)/);
    assert.match(source, /function clearDisplayFilters\(\)/);
  });


  test("总览计数与分布全部来自传入 summaries", () => {
    const { win, root, dispose } = mountClusterList();
    const overview = win.__acTest.renderClusterOverview();
    assert.ok(overview, "缺少集群总览条");
    root.appendChild(overview);
    assert.match(overview.textContent, /集群总览/);
    assert.match(overview.textContent, /近期 3 个任务摘要/);
    assert.equal(clusterStatValue(overview, "running"), "1");
    assert.equal(clusterStatValue(overview, "awaiting-human"), "1");
    assert.equal(clusterStatValue(overview, "blocked"), "0");
    assert.equal(clusterStatValue(overview, "completed"), "1");
    assert.equal(clusterStatValue(overview, "needs-me"), "1");
    assert.deepEqual(clusterChips(overview, "cluster-topology").sort(), ["sharded×1", "single×2"]);
    assert.deepEqual(clusterChips(overview, "cluster-permission").sort(), ["只读×1", "完全×1", "工作区×1"].sort());
    assert.deepEqual(clusterChips(overview, "cluster-risk").sort(), ["r1×1", "r2×1", "r3×1"]);
    dispose();
  });

  test("摘要缺拓扑/风险时不猜值：归入「未标注」并计入全量；未决审批也算需要我", () => {
    const { win, dispose } = mountClusterList();
    const hook = win.__acTest;
    const campaigns = hook.summarizeCampaigns().concat([
      hook.projectCampaign({ id: "c-w27-d", status: "running", objective: "缺字段" }),
    ]);
    const overview = hook.clusterOverview(campaigns);
    assert.equal(overview.total, 4);
    assert.ok(overview.topology.some((entry) => entry.key === "未标注" && entry.count === 1), "缺拓扑应归入未标注");
    assert.ok(overview.risk.some((entry) => entry.key === "未标注" && entry.count === 1), "缺风险应归入未标注");
    assert.ok(overview.permission.some((entry) => entry.key === "readonly"), "缺权限必须 fail-closed 显示只读");
    const pendingOnly = hook.projectCampaign({ id: "c-w27-e", status: "running", pendingApprovals: 2 });
    assert.equal(hook.campaignNeedsMe(pendingOnly), true, "有未决审批的任务算需要我");
    assert.equal(hook.campaignNeedsMe(hook.projectCampaign({ id: "c-w27-f", status: "running" })), false);
    dispose();
  });

  test("执行证据卡片带权限 badge、拓扑标签与「需要我」chip（不只靠颜色）", () => {
    const { win, dispose } = mountClusterList();
    const hook = win.__acTest;
    const cards = hook.dock.list.campaigns.map(hook.projectCampaign).map((campaign) => hook.renderCampaignCard(campaign));
    assert.equal(cards.length, 3);
    const cardB = cards.find((card) => card.getAttribute("data-campaign") === "c-w27-b");
    assert.equal(cardB.getAttribute("data-needs-me"), "1");
    assert.equal(cardB.querySelector(".ac-needs-chip").textContent, "需要我");
    assert.equal(cardB.getAttribute("data-permission"), "workspace");
    assert.match(cardB.querySelector(".ac-permission").textContent, /工作区/);
    assert.match(cardB.querySelector(".ac-card-topology").textContent, /sharded/);
    const cardA = cards.find((card) => card.getAttribute("data-campaign") === "c-w27-a");
    assert.equal(cardA.getAttribute("data-needs-me"), null);
    assert.equal(cardA.getAttribute("data-permission"), "readonly");
    dispose();
  });
});


function hookNoticeIs403(root) {
  var n = root && root.querySelector ? root.querySelector(".ac-notice") : null;
  return !!(n && /403|无权限|未授权/.test(n.textContent || ""));
}

describe("token 注入时序（桌面宿主延迟注入回归）", () => {
  test("token 延迟 80ms 注入：等待后再请求，不先发请求也不弹 403", async () => {
    const calls = [];
    const state = { ok: true, campaigns: [], counts: { total: 0 }, usage: {}, queue: {}, models: { catalog: [] }, defaultModel: null, runner: {} };
    const fetch = (url, init) => {
      calls.push({ url, headers: init.headers });
      return Promise.resolve({ ok: true, text: () => Promise.resolve(JSON.stringify(state)) });
    };
    const { win, root, dispose } = mountPanel({ inject: false, realTimers: true, fetch });
    try {
      await new Promise((resolve) => setTimeout(resolve, 40));
      const stateCalls = () => calls.filter((call) => /\/api\/state/.test(call.url));
      assert.equal(stateCalls().length, 0, "token 未就绪前不应发数据请求");
      assert.ok(calls.some((call) => /\/api\/bootstrap/.test(call.url)), "应先尝试 bootstrap 换 token");
      win.AGENT_CLUSTER_TOKEN = "late-token";
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.ok(stateCalls().length > 0, "token 注入后应发起数据请求");
      assert.equal(stateCalls()[0].headers["x-agent-cluster-token"], "late-token");
      assert.doesNotMatch(root.textContent, /403|无权限|未授权/, "不应出现 403 提示");
      assert.equal(hookNoticeIs403(root), false, "不应把 403 伪装成其它提示");
      assert.ok(root.querySelector('[data-field="workbench"]'), "token 到位后应渲染项目工作台");
    } finally {
      dispose();
    }
  });
});

// ---------- W34：管理架构图 / 项目负责人筛选 / 项目负责人归档（W61：架构图由「组织」页承接；旧工具栏/归档在技术细节） ----------
describe("W34 管理架构图与项目负责人归档（W61：组织页承载架构；旧工具栏与归档在技术细节）", () => {
  function seedDock(hook, archived) {
    const project = hook.projectCampaign;
    hook.dock.list = {
      campaigns: [
        project({ id: "c-w34-a", status: "running", objective: "审计 A", supervisor: { sessionId: "sess-supervisor-a", agent: "lead-a" }, units: "1/2", nodes: 2, approvals: [{ state: "pending" }], updatedAt: "2026-12-15T10:00:00.000Z" }),
        project({ id: "c-w34-b", status: "running", objective: "审计 B", supervisor: { sessionId: "sess-supervisor-a", agent: "lead-a" }, units: "0/1", nodes: 1, updatedAt: "2026-12-15T09:00:00.000Z" }),
        project({ id: "c-w34-c", status: "completed", objective: "审计 C", supervisor: { sessionId: "sess-supervisor-b" }, units: "1/1", nodes: 1, updatedAt: "2026-12-15T08:00:00.000Z" }),
        project({ id: "c-w34-d", status: "completed", objective: "历史无项目负责人", units: "1/1", nodes: 1, updatedAt: "2026-12-15T07:00:00.000Z" }),
      ],
      total: 4,
      scope: "recent",
      archivedSupervisors: archived || {},
      // W61：在岗名册驱动「组织」页与项目负责人详情页（旧技术细节仍按任务里的 supervisor 分组）。
      projectOwners: {
        workspaces: [
          {
            workspaceId: "ws-a",
            generation: 1,
            primary: { projectOwnerId: "project-owner-a", sessionId: "sess-supervisor-a", state: "active", name: "lead-a", createdAt: "2026-12-15T00:00:00.000Z" },
            tempCandidates: [],
          },
          {
            workspaceId: "ws-b",
            generation: 1,
            primary: { projectOwnerId: "project-owner-b", sessionId: "sess-supervisor-b", state: "active", name: "lead-b", createdAt: "2026-12-15T00:00:00.000Z" },
            tempCandidates: [],
          },
        ],
      },
    };
    hook.dock.listLoading = false;
    hook.dock.listError = null;
  }

  function fetchStub(calls) {
    const archived = { "s:sess-supervisor-b": { archivedAt: "2026-12-15T00:00:00.000Z", by: "owner:local" } };
    return (url, init) => {
      const body = init && init.body ? JSON.parse(init.body) : null;
      calls.push({ url: String(url), body, init: init || {} });
      if (/\/api\/campaign/.test(String(url))) {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({
            ok: true,
            topology: { nodes: [{ id: "u1", kind: "unit", title: "执行 A", status: "running" }] },
          })),
        });
      }
      if (body && body.key && /supervisors\/archive/.test(String(url))) {
        if (body.archived) archived[body.key] = { archivedAt: "2026-12-15T00:00:00.000Z", by: "owner:local" };
        else delete archived[body.key];
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({
          ok: true,
          key: body && body.key,
          archived: !!(body && body.archived),
          archivedSupervisors: Object.assign({}, archived),
        })),
      });
    };
  }





  test("源码契约：归档路由/两段式确认都写在面板里（W62：旧管理架构图 renderOrgChart 已删除）", () => {
    assert.doesNotMatch(source, /function renderOrgChart\(\)/);
    assert.doesNotMatch(source, /data-field", "org-chart"/);
    assert.match(source, /ac-tree-row/);
    assert.match(source, /function appendTaskRows/);
    assert.match(source, /function visibleSupervisorGroups\(\)/);
    assert.match(source, /\/api\/supervisors\/archive/);
    assert.match(source, /function requestArchiveToggle\(key, archived\)/);
    assert.match(source, /dock\.archiveConfirm === key/);
    assert.match(source, /data-field", "archive-confirm"/);
    assert.match(source, /is-archived/);
    assert.match(source, /只影响展示，不改变验收分母/);
  });
});

describe("W38 面板状态字段：停批 / 汇报投递 / 执行体 / 影子子代理", () => {
  function mountWithModel() {
    return mountPanel({ source: instrumentPanelSource(source), panelModel });
  }

  test("停批：详情投影渲染 blocked:<code> 徽标与原因行", () => {
    const { win, root, dispose } = mountWithModel();
    const hook = win.__acTest;
    const campaign = hook.projectCampaign({
      id: "c-w38-blocked",
      objective: "停批任务",
      status: "blocked",
      blocked: { code: "dependency_unsatisfiable", reason: "依赖节点失败", nodeId: "u-9" },
      counts: {},
      tokens: { input: 0, output: 0 },
    });
    root.appendChild(hook.renderCampaignCard(campaign));
    // 真实类名是 .ac-badge（面板 Badge helper）；按 textContent 过滤避免脆弱选择器。
    const labels = root.querySelectorAll(".ac-badge").map((el) => el.textContent);
    assert.ok(labels.indexOf("blocked:dependency_unsatisfiable") >= 0, "卡片缺 blocked code 徽标：" + labels.join(","));
    assert.match(root.textContent, /依赖节点失败/);

    hook.dock.detail = { campaign, scorecard: null };
    const overview = hook.renderOverview(campaign);
    assert.match(overview.textContent, /停批原因/);
    assert.match(overview.textContent, /dependency_unsatisfiable/);
    assert.match(overview.textContent, /受影响节点/);
    assert.match(overview.textContent, /u-9/);
    dispose();
  });

  test("汇报投递：失败条数渲染 danger 徽标与详情提示", () => {
    const { win, root, dispose } = mountWithModel();
    const hook = win.__acTest;
    const campaign = hook.projectCampaign({
      id: "c-w38-reports",
      objective: "汇报任务",
      status: "running",
      reports: [
        { id: "r1", kind: "progress", text: "第一步完成", deliveryState: "failed", deliveryError: "agent_not_connected" },
        { id: "r2", kind: "progress", text: "第二步进行中", deliveryState: "delivered" },
      ],
      counts: {},
      tokens: { input: 0, output: 0 },
    });
    assert.equal(campaign.reportCounts.total, 2);
    assert.equal(campaign.reportCounts.pending, 0);
    assert.equal(campaign.reportCounts.failed, 1);
    root.appendChild(hook.renderCampaignCard(campaign));
    const labels = root.querySelectorAll(".ac-badge").map((el) => el.textContent);
    assert.ok(labels.some((text) => /汇报/.test(text) && /失败/.test(text)), "卡片缺汇报失败徽标：" + labels.join(","));
    hook.dock.detail = { campaign, scorecard: null };
    const overview = hook.renderOverview(campaign);
    assert.match(overview.textContent, /汇报/);
    assert.match(overview.textContent, /失败 1 条（agent 未收到）/);

    const autonomy = hook.renderAutonomySection(campaign);
    root.appendChild(autonomy);
    assert.match(autonomy.textContent, /汇报失败 1/);
    const failedChips = autonomy.querySelectorAll('[data-delivery-state="failed"]');
    assert.equal(failedChips.length, 1, "失败的那条汇报应带 failed 投递徽标");
    assert.match(failedChips[0].textContent, /汇报失败/);

    const group = {
      key: "s:w38",
      count: 1,
      campaigns: [campaign],
      pending: 0,
      openQuestions: 0,
      statuses: { running: 1 },
      updatedAt: campaign.updatedAt,
      sample: campaign,
    };
    assert.match(hook.renderSupervisorCard(group).textContent, /汇报失败 1/);
    dispose();
  });

  test("汇报投递：inbox 显示已入收件箱中性徽标，不计失败/待投递", () => {
    const { win, root, dispose } = mountWithModel();
    const hook = win.__acTest;
    const campaign = hook.projectCampaign({
      id: "c-w81-inbox",
      objective: "报告入箱",
      status: "running",
      reports: [
        { id: "r1", kind: "progress", text: "周期进展", deliveryState: "inbox", deliveryError: null, hostNotified: false },
        { id: "r2", kind: "progress", text: "投递中", deliveryState: "pending" },
      ],
      counts: {},
      tokens: { input: 0, output: 0 },
    });
    assert.equal(campaign.reportCounts.total, 2);
    assert.equal(campaign.reportCounts.inbox, 1);
    assert.equal(campaign.reportCounts.pending, 1, "inbox 不误计为待投递");
    assert.equal(campaign.reportCounts.failed, 0);
    root.appendChild(hook.renderCampaignCard(campaign));
    const countsChip = root.querySelector('[data-reports-inbox="1"]');
    assert.ok(countsChip, "卡片汇报徽标应带 inbox 计数");
    assert.match(countsChip.textContent, /汇报 2 · 入箱 1/);
    assert.equal(countsChip.getAttribute("data-reports-failed"), "0");
    assert.match(countsChip.title, /收件箱/);
    const autonomy = hook.renderAutonomySection(campaign);
    root.appendChild(autonomy);
    const chip = autonomy.querySelector('[data-delivery-state="inbox"]');
    assert.ok(chip, "inbox 汇报应有投递状态徽标");
    assert.equal(chip.textContent, "汇报已入收件箱");
    assert.match(chip.className, /ac-tone-mute/);
    assert.doesNotMatch(chip.className, /ac-tone-danger/);
    assert.match(chip.title, /收件箱/);
    assert.doesNotMatch(chip.title, /未收到投递通知/);
    hook.dock.detail = { campaign, scorecard: null };
    const overview = hook.renderOverview(campaign);
    assert.match(overview.textContent, /入箱 1/);
    assert.doesNotMatch(overview.textContent, /失败 1 条/);
    dispose();
  });

  test("执行体：expectedMode/actualMode 不一致时显示 子代理→会话（danger）", () => {
    const { win, root, dispose } = mountWithModel();
    const hook = win.__acTest;
    const node = hook.projectNode({ id: "u-w38", kind: "unit", status: "running", expectedMode: "subagent", actualMode: "session" });
    const row = hook.renderNodeRow(node);
    root.appendChild(row);
    const labels = row.querySelectorAll(".ac-badge").map((el) => el.textContent);
    assert.ok(labels.indexOf("子代理→会话") >= 0, "节点行缺执行体偏差徽标：" + labels.join(","));
    const modeChips = row.querySelectorAll("[data-mode]");
    assert.equal(modeChips.length, 1);
    assert.equal(modeChips[0].getAttribute("data-mode"), "子代理→会话");
    assert.match(modeChips[0].className, /ac-tone-danger/);

    const legacy = hook.projectNode({ id: "u-w38-legacy", kind: "unit", status: "running", sessionMode: "subagent" });
    assert.match(hook.renderNodeRow(legacy).textContent, /子代理/);
    const missing = hook.projectNode({ id: "u-w38-missing", kind: "unit", status: "pending" });
    assert.equal(hook.renderNodeRow(missing).querySelectorAll(".ac-node-mode").length, 0, "缺执行体字段时不加徽标");

    hook.dock.detail = {
      campaign: hook.projectCampaign({ id: "c-w38-mode", objective: "执行体", status: "running", counts: {}, tokens: { input: 0, output: 0 } }),
      scorecard: null,
    };
    hook.dock.nodes = [node];
    assert.match(hook.renderHierarchyTab().textContent, /子代理→会话/);
    dispose();
  });

  test("影子子代理：observedSubagents 渲染未纳管行与折叠列表；空/缺字段不渲染", () => {
    const { win, root, dispose } = mountWithModel();
    const hook = win.__acTest;
    const campaign = hook.projectCampaign({
      id: "c-w38-shadow",
      objective: "影子任务",
      status: "running",
      observedSubagents: [
        { id: "sa-12345678", label: "lint", mode: "one-shot", activity: "running", depth: 1, governance: "unmanaged" },
      ],
      counts: {},
      tokens: { input: 0, output: 0 },
    });
    hook.dock.detail = { campaign, scorecard: null };
    hook.dock.advanced = true; // 影子子代理属技术细节，默认收起
    const overview = hook.renderOverview(campaign);
    assert.match(overview.textContent, /未纳管子代理/);
    assert.match(overview.textContent, /lint/);
    assert.match(overview.textContent, /unmanaged/);
    const details = overview.querySelector('[data-key="observed-subagents"]');
    assert.ok(details, "缺少影子子代理折叠列表");
    assert.equal(details.tagName, "DETAILS");

    const group = {
      key: "s:w38-shadow",
      count: 1,
      campaigns: [campaign],
      pending: 0,
      openQuestions: 0,
      statuses: { running: 1 },
      updatedAt: campaign.updatedAt,
      sample: campaign,
    };
    assert.match(hook.renderSupervisorCard(group).textContent, /影子 1/);

    const empty = hook.projectCampaign({
      id: "c-w38-shadow-empty",
      objective: "无影子",
      status: "running",
      observedSubagents: [],
      counts: {},
      tokens: { input: 0, output: 0 },
    });
    hook.dock.detail = { campaign: empty, scorecard: null };
    const emptyOverview = hook.renderOverview(empty);
    assert.doesNotMatch(emptyOverview.textContent, /未纳管子代理/);
    dispose();
  });
});

describe("W41 面板纳管展示：原生纳管 / 事后追认 / 证据等级 / 影子子代理观察 / 原生会话", () => {
  function mountWithModel() {
    return mountPanel({ source: instrumentPanelSource(source), panelModel });
  }

  function baseCampaign(extra) {
    return {
      id: "c-w41",
      objective: "W41 纳管展示任务",
      status: "running",
      counts: {},
      tokens: { input: 0, output: 0 },
      ...extra,
    };
  }

  function badgeByText(root, text) {
    return root.querySelectorAll(".ac-badge").filter((el) => el.textContent === text)[0] || null;
  }

  test("attach 模式：卡片与详情显示「原生纳管」「纳管前未受治理」，概览给出证据等级「纳管后核验」", () => {
    const { win, root, dispose } = mountWithModel();
    const hook = win.__acTest;
    const campaign = hook.projectCampaign(baseCampaign({
      id: "c-w41-attach",
      adoption: {
        mode: "attach",
        governedFrom: "2026-12-15T10:00:00.000Z",
        attachedAt: "2026-12-15T11:00:00.000Z",
        evidenceGrade: "attached",
        preAttachUngoverned: true,
        declared: { risk: "r2", writeMode: "partitioned", stage: "S2" },
      },
    }));
    // 投影不丢字段：adoption 原样进入面板 campaign。
    assert.equal(campaign.adoption.mode, "attach");
    assert.equal(campaign.adoption.evidenceGrade, "attached");
    assert.equal(campaign.adoption.preAttachUngoverned, true);
    assert.equal(campaign.observedSubagents.length, 0);

    const card = hook.renderCampaignCard(campaign);
    root.appendChild(card);
    assert.match(card.textContent, /原生纳管/);
    assert.match(card.textContent, /纳管前未受治理/);
    assert.doesNotMatch(card.textContent, /事后追认/);
    assert.doesNotMatch(card.textContent, /影子子代理/, "无观测项时卡片不渲染影子摘要");
    const nativeChip = badgeByText(card, "原生纳管");
    assert.ok(nativeChip, "卡片缺「原生纳管」徽标");
    assert.match(nativeChip.className, /ac-tone-ok/);
    assert.equal(nativeChip.getAttribute("data-adoption-mode"), "attach");
    const preChip = badgeByText(card, "纳管前未受治理");
    assert.ok(preChip, "卡片缺「纳管前未受治理」徽标");
    assert.match(preChip.className, /ac-tone-warn/);
    assert.equal(preChip.getAttribute("data-pre-attach-ungoverned"), "1");

    const head = hook.renderDetailHead(campaign);
    assert.match(head.textContent, /原生纳管/);
    assert.match(head.textContent, /纳管前未受治理/);

    hook.dock.detail = { campaign, scorecard: null };
    const overview = hook.renderOverview(campaign);
    assert.match(overview.textContent, /原生纳管/);
    assert.match(overview.textContent, /纳管前未受治理/);
    assert.match(overview.textContent, /证据等级：纳管后核验（attached）/);
    const gradeRow = overview.querySelector('[data-evidence-grade="attached"]');
    assert.ok(gradeRow, "概览缺证据等级行");
    assert.match(gradeRow.textContent, /纳管后核验/);
    assert.match(badgeByText(overview, "纳管前未受治理").className, /ac-tone-warn/);
    assert.equal(overview.querySelector('[data-key="observed-subagents"]'), null, "无观测项时不渲染影子子代理列表");
    dispose();
  });

  test("auto 模式（cluster_workspace_open 自动纳管）：显示「自动纳管」，不显示「纳管前未受治理」，证据等级为治理内产生", () => {
    const { win, root, dispose } = mountWithModel();
    const hook = win.__acTest;
    const campaign = hook.projectCampaign(baseCampaign({
      id: "c-w41-auto",
      adoption: {
        mode: "auto",
        governedFrom: "2026-12-15T10:00:00.000Z",
        attachedAt: "2026-12-15T10:00:00.000Z",
        evidenceGrade: "governed",
        preAttachUngoverned: false,
        declared: { risk: "r1", writeMode: "readOnly", stage: "S1" },
      },
    }));
    assert.equal(campaign.adoption.mode, "auto");

    const card = hook.renderCampaignCard(campaign);
    root.appendChild(card);
    assert.match(card.textContent, /自动纳管/);
    assert.doesNotMatch(card.textContent, /纳管前未受治理/);
    assert.doesNotMatch(card.textContent, /原生纳管/);
    const chip = badgeByText(card, "自动纳管");
    assert.ok(chip, "卡片缺「自动纳管」徽标");
    assert.equal(chip.getAttribute("data-adoption-mode"), "auto");
    assert.match(chip.className, /ac-tone-ok/);

    hook.dock.detail = { campaign, scorecard: null };
    const overview = hook.renderOverview(campaign);
    assert.match(overview.textContent, /自动纳管/);
    assert.match(overview.textContent, /证据等级：治理内产生（governed）/);
    assert.equal(overview.querySelector('[data-pre-attach-ungoverned]'), null, "auto 不应出现未受治理警示");
    dispose();
  });

  test("evidence 模式：显示「事后追认」，概览证据等级为「仅追认」（evidence-only）", () => {
    const { win, dispose } = mountWithModel();
    const hook = win.__acTest;
    const campaign = hook.projectCampaign(baseCampaign({
      id: "c-w41-evidence",
      adoption: {
        mode: "evidence",
        governedFrom: "2026-12-15T10:00:00.000Z",
        attachedAt: "2026-12-15T12:00:00.000Z",
        evidenceGrade: "evidence-only",
        preAttachUngoverned: true,
        declared: { risk: "r1", writeMode: "readOnly", stage: "S1" },
      },
    }));
    const card = hook.renderCampaignCard(campaign);
    assert.match(card.textContent, /事后追认/);
    assert.doesNotMatch(card.textContent, /原生纳管/);
    const evidenceChip = badgeByText(card, "事后追认");
    assert.ok(evidenceChip, "卡片缺「事后追认」徽标");
    assert.match(evidenceChip.className, /ac-tone-warn/);
    assert.equal(evidenceChip.getAttribute("data-adoption-mode"), "evidence");

    const head = hook.renderDetailHead(campaign);
    assert.match(head.textContent, /事后追认/);
    assert.doesNotMatch(head.textContent, /原生纳管/);

    hook.dock.detail = { campaign, scorecard: null };
    const overview = hook.renderOverview(campaign);
    assert.match(overview.textContent, /事后追认/);
    assert.match(overview.textContent, /证据等级：仅追认（evidence-only）/);
    assert.doesNotMatch(overview.textContent, /原生纳管/);
    assert.equal(overview.querySelector('[data-evidence-grade="evidence-only"]') !== null, true);
    dispose();
  });

  test("run 模式：不显示任何纳管徽章；证据等级「治理内产生」；旧数据不渲染多余内容", () => {
    const { win, dispose } = mountWithModel();
    const hook = win.__acTest;
    const governed = hook.projectCampaign(baseCampaign({
      id: "c-w41-run",
      adoption: {
        mode: "run",
        governedFrom: "2026-12-15T10:00:00.000Z",
        attachedAt: null,
        evidenceGrade: "governed",
        preAttachUngoverned: false,
        declared: { risk: "r1", writeMode: "readOnly", stage: "S1" },
      },
    }));
    const card = hook.renderCampaignCard(governed);
    for (const text of ["原生纳管", "事后追认", "纳管前未受治理"]) {
      assert.ok(card.textContent.indexOf(text) < 0, "run 模式卡片不应出现「" + text + "」");
    }
    assert.equal(card.querySelectorAll("[data-adoption-mode]").length, 0, "run 模式不渲染纳管徽章");
    const head = hook.renderDetailHead(governed);
    assert.ok(head.textContent.indexOf("原生纳管") < 0);
    assert.ok(head.textContent.indexOf("纳管前未受治理") < 0);
    hook.dock.detail = { campaign: governed, scorecard: null };
    const overview = hook.renderOverview(governed);
    assert.ok(overview.textContent.indexOf("原生纳管") < 0, "run 模式概览不应出现「原生纳管」");
    assert.ok(overview.textContent.indexOf("纳管前未受治理") < 0, "run 模式概览不应出现「纳管前未受治理」");
    assert.ok(overview.textContent.indexOf("事后追认") < 0);
    assert.equal(overview.querySelector('[data-adoption-row]'), null, "run 模式不渲染纳管徽标行");
    assert.equal(overview.querySelectorAll(".ac-adoption-badge").length, 0);
    assert.equal(overview.querySelectorAll(".ac-adoption-preattach").length, 0);
    assert.match(overview.textContent, /证据等级：治理内产生（governed）/);

    // 旧数据（无 adoption / 无 observedSubagents）：不渲染任何新增内容。
    const legacy = hook.projectCampaign(baseCampaign({ id: "c-w41-legacy" }));
    assert.equal(legacy.adoption, null);
    assert.deepEqual(legacy.observedSubagents, []);
    const legacyCard = hook.renderCampaignCard(legacy);
    for (const text of ["原生纳管", "事后追认", "纳管前未受治理", "影子子代理"]) {
      assert.ok(legacyCard.textContent.indexOf(text) < 0, "旧数据卡片不应出现「" + text + "」");
    }
    assert.equal(legacyCard.querySelectorAll(".ac-adoption-badge,.ac-adoption-preattach,.ac-card-observed").length, 0);
    const legacyHead = hook.renderDetailHead(legacy);
    assert.equal(legacyHead.querySelectorAll(".ac-adoption-badge,.ac-adoption-preattach").length, 0);
    hook.dock.detail = { campaign: legacy, scorecard: null };
    const legacyOverview = hook.renderOverview(legacy);
    for (const text of ["原生纳管", "事后追认", "纳管前未受治理", "证据等级", "影子子代理", "未纳管子代理", "未纳管 · 仅观测"]) {
      assert.ok(legacyOverview.textContent.indexOf(text) < 0, "旧数据概览不应出现「" + text + "」");
    }
    assert.equal(legacyOverview.querySelectorAll(".ac-observed-section,[data-adoption-row],[data-evidence-grade]").length, 0);
    dispose();
  });

  test("observedSubagents 两条（running/inactive）：卡片与概览显示「影子子代理 2 个」，概览逐条列出 label/短 id/活动并注明仅观测", () => {
    const { win, root, dispose } = mountWithModel();
    const hook = win.__acTest;
    const campaign = hook.projectCampaign(baseCampaign({
      id: "c-w41-shadow",
      adoption: {
        mode: "attach",
        governedFrom: "2026-12-15T10:00:00.000Z",
        attachedAt: "2026-12-15T11:00:00.000Z",
        evidenceGrade: "attached",
        preAttachUngoverned: false,
        declared: { risk: "r1", writeMode: "readOnly", stage: "S1" },
      },
      observedSubagents: [
        { subagentId: "subagent-aaaa1111", parentSessionId: "session-root", label: "代码巡检", activity: "running", at: "2026-12-15T10:01:00.000Z" },
        { subagentId: "subagent-bbbb2222", parentSessionId: "session-root", label: "文档校对", activity: "inactive", at: "2026-12-15T09:59:00.000Z" },
      ],
    }));
    assert.equal(campaign.adoption.preAttachUngoverned, false);
    assert.equal(campaign.observedSubagents.length, 2);

    const card = hook.renderCampaignCard(campaign);
    root.appendChild(card);
    assert.match(card.textContent, /影子子代理 2 个/);
    assert.match(card.textContent, /原生纳管/);
    assert.doesNotMatch(card.textContent, /纳管前未受治理/, "preAttachUngoverned=false 不显示告警徽标");
    const cardObserved = card.querySelector(".ac-card-observed");
    assert.ok(cardObserved, "卡片缺影子子代理摘要");
    assert.equal(cardObserved.getAttribute("data-observed-count"), "2");
    assert.match(cardObserved.className, /ac-tone-warn/);

    hook.dock.detail = { campaign, scorecard: null };
    hook.dock.advanced = true;
    const overview = hook.renderOverview(campaign);
    assert.match(overview.textContent, /影子子代理 2 个/);
    assert.match(overview.textContent, /未纳管 · 仅观测/);
    assert.match(overview.textContent, /未受治理、不计容量、不验收/);
    assert.match(overview.textContent, /代码巡检/);
    assert.match(overview.textContent, /文档校对/);
    assert.match(overview.textContent, /aaaa1111/);
    assert.match(overview.textContent, /bbbb2222/);
    assert.doesNotMatch(overview.textContent, /subagent-aaaa1111/, "概览只展示短 id，不展示完整 subagentId");
    assert.match(overview.textContent, /运行中/);
    assert.match(overview.textContent, /已停止/);

    const section = overview.querySelector(".ac-observed-section");
    assert.ok(section, "概览缺影子子代理摘要区");
    assert.equal(section.getAttribute("data-observed-count"), "2");
    const details = overview.querySelector('[data-key="observed-subagents"]');
    assert.ok(details, "概览缺影子子代理明细");
    assert.equal(details.tagName, "DETAILS");
    const rows = details.querySelectorAll(".ac-observed-row");
    assert.equal(rows.length, 2);
    assert.equal(rows[0].getAttribute("data-subagent-id"), "subagent-aaaa1111");
    assert.equal(rows[1].getAttribute("data-subagent-id"), "subagent-bbbb2222");
    assert.match(rows[0].textContent, /代码巡检/);
    assert.match(rows[0].textContent, /运行中/);
    assert.match(rows[0].textContent, /未纳管 · 仅观测/);
    assert.match(rows[1].textContent, /文档校对/);
    assert.match(rows[1].textContent, /已停止/);
    assert.match(rows[1].textContent, /未纳管 · 仅观测/);
    const activities = details.querySelectorAll(".ac-observed-activity");
    assert.equal(activities.length, 2);
    assert.equal(activities[0].getAttribute("data-activity"), "running");
    assert.equal(activities[0].textContent, "运行中");
    assert.match(activities[0].className, /ac-tone-ok/);
    assert.equal(activities[1].getAttribute("data-activity"), "inactive");
    assert.equal(activities[1].textContent, "已停止");
    assert.match(activities[1].className, /ac-tone-mute/);
    dispose();
  });

  test("节点原生会话：sessionMode=native 或带节点级 adoption 时节点行/层级/泳道卡片显示「原生会话」，旧节点不显示", () => {
    const { win, root, dispose } = mountWithModel();
    const hook = win.__acTest;
    const nativeNode = hook.projectNode({ id: "u-w41-native", kind: "unit", title: "原生执行节点", status: "running", sessionMode: "native", sessionId: "sess-native-1" });
    assert.equal(nativeNode.sessionMode, "native");
    assert.equal(nativeNode.adoption, null);
    const row = hook.renderNodeRow(nativeNode);
    root.appendChild(row);
    assert.match(row.textContent, /原生会话/);
    assert.match(row.textContent, /原生执行节点/);
    const nativeChip = row.querySelector('[data-native-session="1"]');
    assert.ok(nativeChip, "节点行缺「原生会话」徽标");
    assert.equal(nativeChip.textContent, "原生会话");
    assert.match(nativeChip.className, /ac-node-native/);
    assert.match(nativeChip.className, /ac-tone-ok/);
    assert.equal(row.querySelectorAll(".ac-node-mode").length, 0, "native 不应产生旧的子代理/会话执行体徽标");

    const adoptedNode = hook.projectNode({ id: "u-w41-adopted", kind: "unit", title: "带纳管记录的节点", status: "running", sessionMode: "session", adoption: { mode: "attach", governedFrom: "2026-12-15T10:00:00.000Z", evidenceGrade: "attached" } });
    assert.equal(adoptedNode.sessionMode, "session");
    assert.equal(adoptedNode.adoption.mode, "attach");
    const adoptedRow = hook.renderNodeRow(adoptedNode);
    assert.match(adoptedRow.textContent, /原生会话/);
    assert.equal(adoptedRow.querySelector('[data-native-session="1"]').getAttribute("data-node-adoption-mode"), "attach");

    const legacyNode = hook.projectNode({ id: "u-w41-legacy", kind: "unit", title: "旧子代理节点", status: "running", sessionMode: "subagent" });
    const legacyRow = hook.renderNodeRow(legacyNode);
    assert.match(legacyRow.textContent, /子代理/);
    assert.doesNotMatch(legacyRow.textContent, /原生会话/);
    assert.equal(legacyRow.querySelectorAll("[data-native-session]").length, 0);
    const plainNode = hook.projectNode({ id: "u-w41-plain", kind: "unit", status: "queued" });
    assert.doesNotMatch(hook.renderNodeRow(plainNode).textContent, /原生会话/);

    // 管理层级与依赖泳道卡片（通过完整渲染）同样带「原生会话」。
    const campaign = hook.projectCampaign(baseCampaign({ id: "c-w41-nodes", counts: { running: 2, pending: 1 }, nodeCount: 3, units: 1, acceptedUnits: 0, totalUnits: 1 }));
    hook.dock.detail = { campaign, scorecard: null };
    hook.dock.nodes = [nativeNode, adoptedNode, legacyNode, plainNode];
    const hierarchy = hook.renderHierarchyTab();
    const hierChips = hierarchy.querySelectorAll(".ac-node-native");
    assert.equal(hierChips.length, 2, "层级视图只给 native/adoption 节点加「原生会话」");
    assert.equal(hierChips.filter((el) => el.textContent === "原生会话").length, 2);
    const hierNodes = hierarchy.querySelectorAll(".ac-hier-node");
    assert.equal(hierNodes.length, 4);
    const legacyHier = hierNodes.filter((el) => el.getAttribute("data-node") === "u-w41-legacy")[0];
    assert.ok(legacyHier, "层级视图缺旧子代理节点行");
    assert.ok(legacyHier.textContent.indexOf("原生会话") < 0, "旧子代理节点不应显示「原生会话」");
    assert.equal(legacyHier.querySelectorAll("[data-native-session]").length, 0);

    // 泳道卡片同样带「原生会话」。
    const nativeCard = hook.renderNodeCard(nativeNode, null);
    assert.match(nativeCard.textContent, /原生执行节点/);
    assert.match(nativeCard.textContent, /原生会话/);
    assert.equal(nativeCard.querySelectorAll(".ac-node-native").length, 1);
    assert.equal(nativeCard.querySelector(".ac-node-native").textContent, "原生会话");
    assert.doesNotMatch(hook.renderNodeCard(legacyNode, null).textContent, /原生会话/);
    assert.equal(hook.renderNodeCard(plainNode, null).querySelectorAll("[data-native-session]").length, 0);
    dispose();
  });
});

// ---------- 0012：项目负责人卡 / 持久 duty / P0 红点 / 待验收交付（只读投影） ----------
function projectOwnerStatePayload() {
  const future = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const past = new Date(Date.now() - 60 * 1000).toISOString();
  return {
    campaigns: [
      {
        summary: {
          id: "c-projectOwner",
          status: "running",
          units: "1/2",
          objective: "项目负责人卡验收",
          workspaceId: "ws-1",
          projectOwner: {
            projectOwnerId: "project-owner-1",
            sessionId: "sess-project-owner-1",
            name: "阿尔法",
            role: "primary",
            state: "active",
            workspaceId: "ws-1",
            lastSeenAt: past,
            wakeMisses: 2,
            tokenSpent: 1200,
            budget: 2000,
          },
          delivery: { state: "working" },
        },
        detail: {},
      },
      {
        summary: {
          id: "c-delivered",
          status: "delivered",
          units: "2/2",
          objective: "待验收交付任务",
          workspaceId: "ws-1",
          projectOwner: { sessionId: "sess-project-owner-1", name: "阿尔法", role: "primary", state: "active" },
          delivery: {
            state: "delivered",
            deliveredAt: past,
            evidenceHash: "abcdef1234567890",
            acceptanceOwner: "用户",
          },
        },
        detail: {},
      },
    ],
    projectOwners: {
      workspaces: [
        {
          workspaceId: "ws-1",
          mode: "session",
          generation: 2,
          epoch: 3,
          primary: {
            projectOwnerId: "project-owner-1",
            sessionId: "sess-project-owner-1",
            name: "阿尔法",
            lastSeenAt: past,
            createdAt: past,
            state: "active",
          },
          tempCandidates: [{ sessionId: "sess-temp", name: "临时贝塔", expiresAt: future, scope: "探索" }],
        },
      ],
    },
    duty: {
      counts: { open: 1, escalated: 1 },
      tickSeq: 7,
      items: [
        {
          id: "d1",
          kind: "p0.unacked",
          state: "escalated",
          priority: "p0",
          workspaceId: "ws-1",
          campaignId: "c-projectOwner",
          revision: 3,
          attempts: 3,
          createdAt: past,
          dueAt: past,
        },
        {
          id: "d2",
          kind: "campaign.blocked",
          state: "open",
          priority: "p1",
          workspaceId: "ws-1",
          campaignId: "c-projectOwner",
          revision: 2,
          attempts: 0,
          createdAt: past,
          dueAt: future,
          ackDeadline: future,
        },
      ],
    },
  };
}

describe("0012：项目负责人卡（primary/temp/在岗/最近活动/wakeMisses/预算）", () => {

});

describe("0012：持久 duty 列表（kind/状态/attempts/ackDeadline）与 P0 红点", () => {

});

describe("0012：待验收交付视图（delivered 非终态）", () => {

});

describe("0012 §12：视图状态 sup:/projectOwner: 前缀双写双读", () => {
});

describe("W58 刷新恢复：总览默认页不能被降级成监工列表", () => {
});

describe("总览计数与事业群列表同口径", () => {
  test("visibleWorkspaceCount 必须走 visibleWorkspaceGroups（W59 起与主列表/折叠区同口径），且 aobjKeys 不再伪造空 key（W62 已删除旧 renderProjectOwnerHome）", () => {
    const fn = source.match(/function visibleWorkspaceCount\(\)[\s\S]*?\n  \}/);
    assert.ok(fn, "缺少 visibleWorkspaceCount");
    assert.match(fn[0], /visibleWorkspaceGroups\(\)\.length/);
    assert.doesNotMatch(fn[0], /aobjKeys/);
    // 与列表同源：visibleWorkspaceGroups 必须由 partitionWorkspaceGroups(workspaceGroups(...)) 派生。
    const vis = source.match(/function visibleWorkspaceGroups\(\)[\s\S]*?\n  \}/);
    assert.ok(vis, "缺少 visibleWorkspaceGroups");
    assert.match(vis[0], /partitionWorkspaceGroups\(workspaceGroups\(campaigns\)\)\.visible/);
    // W62：旧首页 renderProjectOwnerHome 已无入口，连同假计数一起删除。
    assert.equal(source.match(/function renderProjectOwnerHome\(\)/), null);
    const keys = source.match(/function aobjKeys\(obj\)[\s\S]*?\n  \}/);
    assert.ok(keys, "缺少 aobjKeys");
    assert.doesNotMatch(keys[0], /\[""\]/, "空对象不得返回 [\"\"]（否则总览恒显示 1）");
  });
});

describe("卡片内会话入口不得触发卡片点击，且必须走宿主 openSession", () => {
  test("sessionLink 使用原生 button + preventDefault/stopPropagation + jumpToSession，不依赖 dsh-app 协议", () => {
    const fn = source.match(/function sessionLink\(sessionId, label\)[\s\S]*?\n  \}/);
    assert.ok(fn, "缺少 sessionLink");
    assert.match(fn[0], /addEventListener\("click"/);
    assert.match(fn[0], /preventDefault/);
    assert.match(fn[0], /stopPropagation/);
    assert.match(fn[0], /jumpToSession\(sessionId\)/);
    assert.doesNotMatch(fn[0], /dsh-app:\/\//);
    assert.equal(source.includes("dsh-app://"), false, "面板不再拼接 dsh-app 自定义协议链接");
  });
});

describe("W87/C6-C7 会话入口：宿主 openSession 跳转 + 原生侧栏目标行滚入视口", () => {
  function manualTimers(win) {
    let seq = 0;
    const timers = new Map();
    win.setTimeout = (fn, ms) => { seq += 1; timers.set(seq, { fn, ms }); return seq; };
    win.clearTimeout = (id) => { timers.delete(id); };
    return {
      timers,
      run(ms) {
        for (const [id, timer] of Array.from(timers.entries())) {
          if (timer.ms === ms) {
            timers.delete(id);
            timer.fn();
            return true;
          }
        }
        return false;
      },
    };
  }
  function clickSessionButton(btn) {
    const event = {
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
    };
    const listeners = btn.listeners && btn.listeners.get("click");
    assert.ok(listeners && listeners.length === 1, "会话入口应恰有一个真实 click 监听器");
    listeners.forEach((fn) => fn(event));
    return event;
  }

  test("sessionLink 为原生可聚焦 button（无 href/dsh-app），真实点击 preventDefault+stopPropagation 并调用 openSession", () => {
    const booted = bootPanel({ source: instrumentPanelSource(source), panelModel });
    const opened = [];
    booted.win.AgentClusterPanel.openSession = (sid) => { opened.push(sid); return true; };
    manualTimers(booted.win);
    const btn = booted.win.__acTest.sessionLink("sess-node-c6", "打开会话 ↗");
    assert.ok(btn, "应创建会话入口");
    assert.equal(btn.tagName, "BUTTON", "原生 button 支持 Tab/Enter/Space 键盘操作");
    assert.equal(btn.getAttribute("type"), "button");
    assert.equal(btn.getAttribute("href"), null, "不再带 dsh-app 自定义协议 href");
    assert.equal(btn.getAttribute("target"), null);
    assert.equal(btn.textContent, "打开会话 ↗");
    assert.equal((btn.title || "").includes("sess-node-c6"), false, "title 不暴露原始 sessionId");
    const event = clickSessionButton(btn);
    assert.equal(event.defaultPrevented, true, "点击必须 preventDefault（不触发默认导航/new tab）");
    assert.equal(event.propagationStopped, true, "点击必须 stopPropagation（不落进卡片/行详情）");
    assert.deepEqual(opened, ["sess-node-c6"], "真实点击走宿主 openSession(sessionId)");
  });

  test("openSession 后短延时定位原生侧栏 [role=treeitem][data-row-key=session:id]；延迟渲染有界重试并居中滚入视口", () => {
    const booted = bootPanel({ source: instrumentPanelSource(source), panelModel });
    const { win, doc } = booted;
    const opened = [];
    win.AgentClusterPanel.openSession = (sid) => { opened.push(sid); return true; };
    const timers = manualTimers(win);
    // 先放一条无关行（不能误滚），目标行模拟原生侧栏渲染稍晚出现。
    const otherRow = doc.createElement("div");
    otherRow.setAttribute("role", "treeitem");
    otherRow.setAttribute("data-row-key", "session:sess-other");
    otherRow.setAttribute("aria-selected", "true");
    const otherScrolls = [];
    otherRow.scrollIntoView = (opts) => { otherScrolls.push(opts); };
    doc.body.appendChild(otherRow);
    const btn = win.__acTest.sessionLink("sess-node-c7", "打开会话 ↗");
    const event = clickSessionButton(btn);
    assert.equal(event.defaultPrevented, true);
    assert.equal(event.propagationStopped, true);
    assert.deepEqual(opened, ["sess-node-c7"]);
    assert.equal(timers.run(50), true, "应在下一帧/短延时（50ms）后才扫描原生侧栏");
    assert.equal(otherScrolls.length, 0, "不滚动不相关会话行");
    // 第一次扫描时目标行尚在折叠/未分组，尚未渲染；随后原生侧栏展开并渲染该行。
    const targetRow = doc.createElement("div");
    targetRow.setAttribute("role", "treeitem");
    targetRow.setAttribute("data-row-key", "session:sess-node-c7");
    targetRow.setAttribute("aria-selected", "true");
    const scrolls = [];
    targetRow.scrollIntoView = (opts) => { scrolls.push(opts); };
    doc.body.appendChild(targetRow);
    assert.equal(timers.run(50), true, "找不到时有界重试，下一轮找到目标行");
    assert.equal(scrolls.length, 1, "目标行应被滚入视口一次");
    assert.equal(scrolls[0].block, "center", "目标行必须 scrollIntoView({block:'center'}) 进入可视区，而非仅 selected");
    assert.equal(scrolls[0].inline, "nearest");
    assert.equal(otherScrolls.length, 0);
  });

  test("openSession 后始终找不到目标行：有界重试后静默放弃，不抛错、不操作 workspace", () => {
    const booted = bootPanel({ source: instrumentPanelSource(source), panelModel });
    const { win } = booted;
    win.AgentClusterPanel.openSession = () => true;
    const timers = manualTimers(win);
    const btn = win.__acTest.sessionLink("sess-missing-row", "打开会话 ↗");
    assert.doesNotThrow(() => clickSessionButton(btn));
    let attempts = 0;
    while (timers.run(50)) attempts += 1;
    assert.equal(attempts, 20, "目标行缺失时最多重试 20 次（约 1s），不无限轮询");
    assert.equal(Array.from(timers.timers.values()).some((t) => t.ms === 50), false, "有界重试结束后不再安排 reveal 定时器");
  });

  test("DockPage 卸载不取消 reveal：真实 mountDock→dispose 后，延后出现的原生侧栏行仍居中滚入视口", () => {
    const booted = mountPanel({ source: instrumentPanelSource(source), panelModel });
    const { win, doc, dispose } = booted;
    const opened = [];
    win.AgentClusterPanel.openSession = (sid) => { opened.push(sid); return true; };
    const timers = manualTimers(win);
    const btn = win.__acTest.sessionLink("sess-after-unmount", "打开会话 ↗");
    clickSessionButton(btn);
    assert.deepEqual(opened, ["sess-after-unmount"]);
    assert.equal(
      Array.from(timers.timers.values()).filter((t) => t.ms === 50).length,
      1,
      "跳转事件结束前应已安排一个有界 reveal 定时器",
    );
    // 真实宿主 openSession/selectPanel(null) 提交主区切换后，DockPage 的 React cleanup 会调用
    // mountDock 返回的 dispose；这正是上一轮只靠未卸载 dock stub 未能覆盖的生命周期。
    dispose();
    assert.equal(win.__acTest.dock.destroyed, true, "面板根已销毁，reveal 仍应独立存活");
    const targetRow = doc.createElement("div");
    targetRow.setAttribute("role", "treeitem");
    targetRow.setAttribute("data-row-key", "session:sess-after-unmount");
    targetRow.setAttribute("aria-selected", "true");
    const scrolls = [];
    targetRow.scrollIntoView = (opts) => { scrolls.push(opts); };
    doc.body.appendChild(targetRow);
    assert.equal(timers.run(50), true, "DockPage teardown 不得清掉已安排的 reveal 定时器");
    assert.equal(scrolls.length, 1);
    assert.equal(scrolls[0].block, "center");
    assert.equal(scrolls[0].inline, "nearest");
    assert.equal(Array.from(timers.timers.values()).some((t) => t.ms === 50), false, "命中后不再安排 reveal 定时器");
  });

  test("宿主未提供 openSession（或返回 false）：降级为可读 warn 提示，不抛错、不安排无效跳转/滚动", () => {
    const booted = bootPanel({ source: instrumentPanelSource(source), panelModel });
    const { win } = booted;
    delete win.AgentClusterPanel.openSession;
    const timers = manualTimers(win);
    const btn = win.__acTest.sessionLink("sess-no-host", "打开会话 ↗");
    const event = clickSessionButton(btn);
    assert.equal(event.defaultPrevented, true);
    assert.equal(event.propagationStopped, true);
    assert.match(win.__acTest.dock.notice.text, /宿主未提供 openSession/);
    assert.match(win.__acTest.dock.notice.text, /原生侧栏手动打开/);
    assert.equal(win.__acTest.dock.notice.tone, "warn");
    assert.equal(timers.run(50), false, "无 openSession 不应安排侧栏 reveal 重试");
    // 宿主有 openSession 但调用失败：同样明确提示，不误报已切换。
    win.AgentClusterPanel.openSession = () => false;
    clickSessionButton(btn);
    assert.match(win.__acTest.dock.notice.text, /宿主 openSession 未能切到目标会话/);
    assert.match(win.__acTest.dock.notice.text, /未能切到目标会话/);
    assert.equal(win.__acTest.dock.notice.tone, "warn");
    assert.equal(timers.run(50), false);
  });

  test("client 模板 makeJump：先 await 宿主 unarchiveSession，再 openSession + selectPanel(null) + revealSessionRow，不创建 workspace", () => {
    const template = readFileSync(new URL("../lib/client.template.js", import.meta.url), "utf8");
    const fn = template.match(/function makeJump\(ctx\) \{[\s\S]*?\n\t\t\}/);
    assert.ok(fn, "缺少 makeJump");
    assert.match(fn[0], /nav\.unarchiveSession\(sessionId\)/);
    assert.match(fn[0], /nav\.openSession\(sessionId\)/);
    const unarchiveIdx = fn[0].indexOf("nav.unarchiveSession(sessionId)");
    const openIdx = fn[0].indexOf("nav.openSession(sessionId)");
    const selectIdx = fn[0].indexOf("layout.selectPanel(null)");
    const revealIdx = fn[0].indexOf("panel.revealSessionRow(sessionId)");
    assert.ok(unarchiveIdx > 0 && openIdx > unarchiveIdx, "必须先取消归档再 openSession");
    assert.ok(selectIdx > openIdx && revealIdx > selectIdx, "必须先切主区再触发原生侧栏滚入视口");
    assert.doesNotMatch(fn[0], /createWorkspace|workspace.*create/i, "C6/W57：不得自动创建或改动 workspace");
  });

  test("makeJump 真等待 unarchiveSession：归档恢复完成前不 openSession；成功后主区切换并安排 reveal", async () => {
    const template = readFileSync(new URL("../lib/client.template.js", import.meta.url), "utf8");
    const fn = template.match(/function makeJump\(ctx\) \{[\s\S]*?\n\t\t\}/);
    assert.ok(fn, "缺少 makeJump");
    const events = [];
    let releaseUnarchive;
    const nav = {
      unarchiveSession(sessionId) {
        events.push("unarchive:" + sessionId);
        return new Promise((resolve) => { releaseUnarchive = resolve; });
      },
      openSession(sessionId) { events.push("open:" + sessionId); },
    };
    const layout = { selectPanel(value) { events.push("selectPanel:" + value); } };
    const ctx = { get(name) { return name === "uiWorkspace" ? nav : name === "layout" ? layout : null; } };
    const win = {
      AgentClusterPanel: { revealSessionRow(sessionId) { events.push("reveal:" + sessionId); } },
    };
    const makeJump = new Function("service", "window", fn[0] + "\nreturn makeJump;")((c, name) => c.get(name), win);
    const pending = makeJump(ctx)("session-archived");
    assert.deepEqual(events, ["unarchive:session-archived"], "取消归档未完成前不得打开或切主区");
    releaseUnarchive();
    assert.equal(await pending, true);
    assert.deepEqual(events, [
      "unarchive:session-archived",
      "open:session-archived",
      "selectPanel:null",
      "reveal:session-archived",
    ]);
  });

  test("jumpToSession 接受 makeJump 的 Promise：等待期间不误报失败，resolve(true) 后才安排 reveal", async () => {
    const booted = bootPanel({ source: instrumentPanelSource(source), panelModel });
    const { win } = booted;
    let resolveOpen;
    win.AgentClusterPanel.openSession = () => new Promise((resolve) => { resolveOpen = resolve; });
    const timers = manualTimers(win);
    const btn = win.__acTest.sessionLink("sess-archived-async", "打开会话 ↗");
    clickSessionButton(btn);
    assert.match(win.__acTest.dock.notice.text, /正在打开该节点会话/);
    assert.equal(timers.run(50), false, "Promise 未完成时不得提前触发侧栏 reveal");
    resolveOpen(true);
    await Promise.resolve();
    assert.match(win.__acTest.dock.notice.text, /已切换到该节点会话/);
    assert.equal(timers.run(50), true, "兼容异步打开后才安排侧栏 reveal");
  });
});

describe("项目负责人筛选下拉的「全部项目负责人（N）」口径", () => {
  test("N 必须是可见项目负责人分组数，而不是任务数 all.length", () => {
    const fn = source.match(/function supervisorSelect\(extraClass\)[\s\S]*?\n  \}/);
    assert.ok(fn, "缺少 supervisorSelect");
    assert.match(fn[0], /全部项目负责人（" \+ allVisibleSupervisorGroups\(\)\.length/);
    assert.doesNotMatch(fn[0], /全部项目负责人（" \+ all\.length/);
  });
});

describe("手册保存提示路径（与 index.js ManualStore 实际目录一致）", () => {
  test("用户手册保存提示写 ~/.dsh/storages/agent-cluster/shared/manuals/，不再写旧根目录 manuals/", () => {
    // index.js: resolveStateDir 默认 <DSH_HOME>/storages/agent-cluster（DSH_HOME 默认 ~/.dsh），
    // 非 legacy 存储的 user 手册目录是 path.join(stateDir, "shared/manuals")。
    assert.match(source, /~\/\.dsh\/storages\/agent-cluster\/shared\/manuals\//);
    assert.doesNotMatch(source, /agent-cluster\/manuals\//);
    assert.doesNotMatch(source, /storages\/agent-cluster\/manuals/);
  });
});

describe("0015 W60：项目负责人卡占用行（真实 DOM 渲染）", () => {
  const busy = () => ({
    state: "busy",
    busyForMs: 185000,
    busyMsToday: 600000,
    nudgesToday: 2,
    busySince: new Date(Date.now() - 185000).toISOString(),
    thresholdMs: 300000,
    sampleIntervalMs: 60000,
    lastSampleAt: new Date().toISOString(),
  });
  const idle = () => ({
    state: "idle",
    busyForMs: null,
    busyMsToday: 125000,
    nudgesToday: 1,
    busySince: null,
    thresholdMs: 300000,
    sampleIntervalMs: 60000,
    lastSampleAt: new Date().toISOString(),
  });



});

// 0015：同一 data-campaign 也出现在组织图/交付行上，派工 chip 断言必须锁定 `.ac-card` 的 campaign 卡本体。
function campaignCardById(root, id) {
  return Array.from(root.querySelectorAll(".ac-card")).find((card) => card.getAttribute("data-campaign") === id) || null;
}

describe("0015 B3：campaign 卡派工 chip（真实 DOM 渲染）", () => {
  const 项目负责人 = {
    projectOwnerId: "project-owner-1",
    sessionId: "sess-1",
    name: "阿尔法",
    role: "primary",
    state: "active",
    workspaceId: "ws-1",
  };
  function dispatchPayload(list) {
    return {
      campaigns: list.map(({ id, dispatch }) => {
        const summary = {
          id,
          status: "running",
          units: "1/2",
          objective: "派工 chip 验收 " + id,
          projectOwner: 项目负责人,
        };
        if (dispatch !== undefined) summary.dispatch = dispatch;
        return { summary, detail: {} };
      }),
    };
  }
  async function renderList(payload) {
    const h = mountPanel({
      source: instrumentPanelSource(source),
      panelModel,
      fetch: stateFetch(payload),
    });
    await flushMicrotasks();
    h.win.__acTest.dock.advanced = true; // W61：旧列表/旧任务卡在第二页技术细节里
    h.win.__acTest.dock.view = "list";
    h.win.__acTest.render();
    // v8：任务卡默认折叠在项目负责人卡的「执行证据」里；逐个点开（重绘会替换卡片节点，故每次按序号重查）。
    const groups = h.root.querySelectorAll(".ac-supervisor-card").length;
    assert.ok(groups >= 1, "应有项目负责人分组卡用于展开执行证据");
    for (let i = 0; i < groups; i += 1) {
      const group = h.root.querySelectorAll(".ac-supervisor-card")[i];
      assert.ok(group, "分组卡应存在：" + i);
      const evidence = group.querySelectorAll("button").find((button) => button.textContent === "执行证据");
      if (evidence) evidence.listeners.get("click")[0]({});
    }
    return h;
  }


});

describe("0015 D / W69：经营口径块只在 资源→诊断 的「统计与经营口径」折叠内唯一挂载（真实 DOM）", () => {
  const TITLE = "经营口径（全库累计·节点 token，不含项目负责人/规划会话）";
  const fullEconomy = () => ({
    version: 1,
    acceptance: { accepted: 4, rejected: 0, cancelled: 1, settled: 5 },
    tokens: { accepted: 4000, cancelled: 500, all: 10000 },
    tokensPerAccepted: { tokens: 4000, accepted: 4 },
    cancelledTokenShare: { cancelled: 500, total: 10000 },
  });
  async function mountState(economy, withEconomy = true) {
    const payload = statePayload();
    if (withEconomy) payload.economy = economy;
    const h = mountPanel({
      source: instrumentPanelSource(source),
      panelModel,
      fetch: stateFetch(payload),
    });
    await flushMicrotasks();
    return h;
  }
  async function gotoDiagnostics(h) {
    // 假 window 的 location.hash 写入会同步派发 hashchange；hash 是唯一路由真源。
    h.win.location.hash = "#/resources/diagnostics";
    h.win.__acTest.render();
    await flushMicrotasks();
    return h.win.__acTest;
  }
  function fireToggle(el) {
    const handlers = el && el.listeners && el.listeners.get ? el.listeners.get("toggle") : null;
    assert.ok(handlers && handlers.length, "诊断折叠缺少 toggle 监听");
    return handlers[0]({});
  }
  function setFold(h, key, open) {
    const details = h.root.querySelector('[data-field="diag-' + key + '"]');
    assert.ok(details, "缺少诊断折叠块 " + key);
    details.open = open;
    fireToggle(details);
    h.win.__acTest.render();
    return details;
  }
  function openTech(h) {
    setFold(h, "stats", true);
    const box = h.root.querySelector('[data-fold-body="diag-stats"]');
    assert.ok(box, "展开诊断统计后应渲染主体");
    return box;
  }




  test("样本小：settled 1~4 时写「样本小」，0 分母仍显示「—」，无验收单时不写「样本小」；重渲染仍唯一", async () => {
    const h = await mountState({
      version: 1,
      acceptance: { accepted: 0, rejected: 1, cancelled: 1, settled: 3 },
      tokens: { accepted: 0, cancelled: 300, all: 700 },
      tokensPerAccepted: { tokens: 0, accepted: 0 },
      cancelledTokenShare: { cancelled: 300, total: 700 },
    });
    const hook = h.win.__acTest;
    hook.render();
    await gotoDiagnostics(h);
    let tech = openTech(h);
    assert.equal(h.root.querySelectorAll('[data-field="economy-block"]').length, 1, "样本小仍只有一个经营口径块");
    assert.ok(tech.querySelector('[data-field="economy-block"]'), "样本小块位于诊断统计内");
    let rows = Array.from(tech.querySelector('[data-field="economy-block"]').querySelectorAll(".ac-economy-row"));
    assert.deepEqual(rows.map((r) => r.textContent), [
      "全验收率：0/3 = 0.0%",
      "每全验收单 token：—",
      "cancelled token 占比：300/700 = 42.9% · cancelled 单 1 个",
      "样本量：样本小",
    ]);
    // 无验收单（settled=0）：不写「样本小」；重渲染仍唯一。
    hook.dock.list.economy = {
      version: 1,
      acceptance: { accepted: 0, rejected: 0, cancelled: 1, settled: 0 },
      tokens: { accepted: 0, cancelled: 100, all: 100 },
      tokensPerAccepted: { tokens: 0, accepted: 0 },
      cancelledTokenShare: { cancelled: 100, total: 100 },
    };
    hook.render();
    assert.equal(h.root.querySelectorAll('[data-field="economy-block"]').length, 1);
    tech = h.root.querySelector('[data-fold-body="diag-stats"]');
    assert.ok(tech);
    const block = tech.querySelector('[data-field="economy-block"]');
    assert.ok(block);
    rows = Array.from(block.querySelectorAll(".ac-economy-row"));
    assert.equal(rows[3].textContent, "样本量：无验收单");
    assert.equal(rows[3].textContent.includes("样本小"), false);
    assert.equal(rows[2].textContent, "cancelled token 占比：100/100 = 100.0% · cancelled 单 1 个");
  });
});

describe("W61 红队终检回归：首屏防御 / 节点缓存签名 / 折叠保持 / 截断 / 文本安全 / 工作区名", () => {
  const RT_PROJECT_OWNER_ID = "project-owner-rt-0001";
  const RT_PROJECT_OWNER_SID = "sess-rt-project-owner-active-0001";
  const RT_LEGACY_SID = "sess-rt-legacy-0001";
  const RT_NOW = "2026-12-16T12:00:00.000Z";

  function rtResponse(payload, status) {
    const code = status === undefined ? 200 : status;
    return {
      ok: code >= 200 && code < 300,
      status: code,
      text: () => Promise.resolve(JSON.stringify(payload)),
    };
  }

  function rtNodes(taskId, count, options) {
    const opts = options || {};
    const status = opts.status || "running";
    const titlePrefix = opts.titlePrefix || "执行体";
    const updatedAt = opts.updatedAt || RT_NOW;
    const base = Date.parse(updatedAt);
    const out = [];
    for (let i = 1; i <= count; i += 1) {
      out.push({
        id: "n-" + taskId + "-" + i,
        kind: "unit",
        title: titlePrefix + " " + taskId + "-" + i,
        status,
        summary: "节点结论 " + taskId + "-" + i,
        sessionId: "sess-rt-node-" + taskId + "-" + i,
        nodeMode: "subagent",
        durationMs: 1000 + i,
        updatedAt: new Date(base - i * 1000).toISOString(),
      });
    }
    return out;
  }

  function rtTask(id, overrides) {
    const base = {
      id,
      status: "running",
      title: "任务 " + id,
      objective: "目标 " + id,
      units: "1/2",
      nodes: 2,
      counts: { pending: 0, running: 2, "awaiting-human": 0, completed: 0, failed: 0 },
      workspaceId: "ws-rt",
      supervisor: { sessionId: RT_PROJECT_OWNER_SID, agent: "审计项目负责人" },
      createdAt: "2026-12-16T00:00:00.000Z",
      updatedAt: RT_NOW,
    };
    return Object.assign(base, overrides || {});
  }

  function rtWorkspace(primaryOverrides, overrides) {
    const primary = Object.assign({
      projectOwnerId: RT_PROJECT_OWNER_ID,
      sessionId: RT_PROJECT_OWNER_SID,
      name: "审计项目负责人",
      state: "active",
      objective: "审计交付",
      occupancy: { state: "busy", busyForMs: 60000, busyMsToday: 120000, nudgesToday: 1, sampleIntervalMs: 60000 },
    }, primaryOverrides || {});
    return Object.assign({
      workspaceId: "ws-rt",
      primary,
      tempCandidates: [],
      ended: [],
    }, overrides || {});
  }

  function rtFixture(options) {
    const opts = options || {};
    const tasks = opts.tasks || [];
    const workspaces = opts.workspaces || [rtWorkspace()];
    const campaigns = tasks.map((task) => ({ summary: task, detail: {} }));
    const payload = {
      ok: true,
      scope: "all",
      total: campaigns.length,
      campaigns,
      projectOwners: { workspaces },
      manuals: [],
      archivedSupervisors: {},
      supervisors: [],
    };
    return {
      payload,
      nodesById: opts.nodesById || {},
      topologies: opts.topologies || {},
      nodeFailures: 0,
    };
  }

  function rtFetch(fixture) {
    const calls = [];
    const fetch = function (url, init) {
      const raw = String(url);
      const parsed = new URL(raw, "http://127.0.0.1:59219");
      const call = {
        url: raw,
        path: parsed.pathname,
        params: Object.fromEntries(parsed.searchParams.entries()),
        init: init || {},
      };
      calls.push(call);
      let status = 200;
      let body = { ok: true };
      if (/\/api\/state$/.test(parsed.pathname)) {
        body = fixture.payload;
      } else if (/\/api\/campaign$/.test(parsed.pathname)) {
        const id = call.params.id;
        if (call.params.lean === "1" && call.params.limit === "200") {
          if (fixture.nodeFailures > 0) {
            fixture.nodeFailures -= 1;
            status = 503;
            body = { ok: false, error: "节点接口临时失败" };
          } else {
            const nodes = Array.isArray(fixture.nodesById[id]) ? fixture.nodesById[id] : [];
            const override = (fixture.topologies && fixture.topologies[id]) || {};
            body = { ok: true, topology: Object.assign({ nodes }, override) };
          }
        } else {
          body = {
            ok: true,
            campaign: { id: id || "unknown", status: "running", objective: "旧详情", updatedAt: RT_NOW },
            nodes: fixture.nodesById[id] || [],
            constraints: [],
            approvals: [],
            events: [],
            ledger: [],
          };
        }
      } else if (/\/api\/models$/.test(parsed.pathname)) {
        body = { ok: true, models: [], overrides: { version: 1, models: {} } };
      } else if (/\/api\/manuals$/.test(parsed.pathname)) {
        body = { ok: true, manuals: fixture.payload.manuals || [] };
      }
      return Promise.resolve(rtResponse(body, status));
    };
    fetch.calls = calls;
    return fetch;
  }

  function rtNodeCalls(calls) {
    return calls.filter((call) => /\/api\/campaign$/.test(call.path) && call.params.lean === "1" && call.params.limit === "200");
  }

  async function rtBoot(fixture, fetch) {
    const stub = fetch || rtFetch(fixture);
    const mounted = mountPanel({ source: instrumentPanelSource(source), panelModel, fetch: stub });
    await flushMicrotasks();
    mounted.win.__acTest.render();
    await flushMicrotasks();
    return Object.assign({}, mounted, { fixture, fetch: stub, calls: stub.calls });
  }

  async function rtRefreshState(h) {
    const hook = h.win.__acTest;
    await hook.loadState({ force: true });
    await flushMicrotasks();
    hook.render();
    await flushMicrotasks();
  }

  function rtClick(el, event) {
    assert.ok(el, "要点击的元素不存在");
    const handlers = el.listeners && el.listeners.get ? el.listeners.get("click") : null;
    assert.ok(handlers && handlers.length, "元素没有 click 监听器");
    return handlers[0](event || {});
  }

  function rtFind(root, selector, campaignId) {
    return root.querySelectorAll(selector).find((el) => el.getAttribute("data-campaign-id") === campaignId);
  }

  function rtElements(root) {
    const out = [];
    const walkNode = (node) => {
      if (!node || node.nodeType !== 1) return;
      out.push(node);
      (node.childNodes || []).forEach(walkNode);
    };
    walkNode(root);
    return out;
  }

  function rtFireToggle(details, open) {
    assert.ok(details, "要展开/收起的 details 不存在");
    details.open = open;
    const handlers = (details.listeners && details.listeners.get("toggle")) || [];
    assert.ok(handlers.length, "details 缺少 toggle 监听器：" + details.getAttribute("data-field"));
    handlers.slice().forEach((handler) => handler({ type: "toggle", target: details }));
  }











  // ---------- W62：组织页项目负责人归档（仅面板软隐藏）/ 恢复 / 旧视图移除 ----------
  function rtArchiveFetch(fixture, mode) {
    const base = rtFetch(fixture);
    const archiveCalls = [];
    const fetch = function (url, init) {
      const parsed = new URL(String(url), "http://127.0.0.1:59219");
      if (/\/api\/workspaces\/hide$/.test(parsed.pathname)) {
        const call = { url: String(url), path: parsed.pathname, init: init || {} };
        archiveCalls.push(call);
        base.calls.push(call);
        if (mode === "network") return Promise.reject(new Error("network down"));
        if (mode === "reject") return Promise.resolve(rtResponse({ ok: false, error: "验证失败：人类确认缺失" }, 200));
        const body = JSON.parse((init && init.body) || "{}");
        const next = Object.assign({}, fixture.payload.hiddenWorkspaces || {});
        if (body.hidden) next[body.key] = { hiddenAt: "2026-12-17T05:30:00.000Z", by: "human", note: "" };
        else delete next[body.key];
        fixture.payload.hiddenWorkspaces = next;
        // 服务端成功写盘后 ui-hidden.json 已合法：后续 /api/state 不再报坏种子。
        fixture.payload.uiHiddenCorrupt = false;
        return Promise.resolve(rtResponse({ ok: true, hiddenWorkspaces: next }, 200));
      }
      return base(url, init);
    };
    fetch.calls = base.calls;
    fetch.archiveCalls = archiveCalls;
    return fetch;
  }













  test("W63 视觉基线：面板 CSS 具备中性设计 token、圆角/留白/轻边框，组织卡与详情筛选有统一类钩子，无第三方依赖", () => {
    for (const token of ["--ac-bg:#ffffff", "--ac-surface-muted:#f7f7f8", "--ac-border:rgba(0,0,0,.08)", "--ac-text-1:#1d1d1f", "--ac-text-2:#6e6e73", "--ac-text-3:#86868b", "--ac-accent:#2563eb", "--ac-warn:#8a5300", "--ac-danger:#d70015", "--ac-radius-card:14px", "--ac-radius-ctrl:8px"]) {
      assert.ok(source.includes(token), "缺少 W63 设计 token：" + token);
    }
    assert.ok(source.includes("function orgW63Css()"), "缺少 W63 统一视觉样式块");
    assert.ok(source.includes(".ac-root .ac-org-projectOwner.is-idle"), "0 在办卡应有紧凑布局样式");
    assert.ok(source.includes("gap:20px") && source.includes("padding:18px 20px 32px"), "组织页/面板需保留足够留白间距");
    assert.ok(source.includes(".ac-root .ac-org-ended-row") && source.includes(".ac-root .ac-org-ended-title"), "已结束摘要应有单行安静样式");
    // W63 R2：整页模式通知吸顶可见，只作用于 page 根滚动容器的直接子通知；非 page 模式原样。
    const pageNoticeRule = source.match(/\.ac-root-page\s*>\s*\.ac-notice\{([^}]*)\}/);
    assert.ok(pageNoticeRule, "缺少 .ac-root-page > .ac-notice 的 page 模式直接通知样式");
    for (const decl of ["position:sticky", "top:8px", "z-index:40", "box-shadow:0 4px 14px rgba(0,0,0,.10)", "margin-top:0"]) {
      assert.ok(pageNoticeRule[1].includes(decl), ".ac-root-page > .ac-notice 缺少声明：" + decl);
    }
    assert.equal(/\.ac-root-page\s*>\s*\.ac-notice\{[^}]*position:(?:fixed|absolute)/.test(source), false, "page 通知用 sticky 吸顶，不应 fixed/absolute 脱离文档流");
    assert.equal(/\.ac-root \.ac-notice\{[^}]*position:(?:sticky|fixed|absolute)/.test(source), false, "非 page 模式通知不得被改成 sticky/fixed/absolute");
    assert.equal(/<link[^>]+https?:|@import\s+url|cdn\./i.test(source), false, "客户端面板不得引入第三方 CDN/样式依赖");
  });

});

// ===========================================================================
// W64：一核五层组织架构页（目录 + 筛选 + hash 路由 + 专属群页 + 隐私 + 按需加载）
// 真实 panel.js + 真实 panel-model + 可控假 fetch；假 window 支持 hashchange 与 History API 计数。
// ===========================================================================
describe("W64 一核五层组织架构页（真实 DOM 渲染）", () => {
  const GK_ALPHA = panelModel.groupKeyOf("ws-alpha");
  const GK_BETA = panelModel.groupKeyOf("ws-beta");
  const GK_GAMMA = panelModel.groupKeyOf("ws-gamma");

  function w64Fixture() {
    const state = {
      ok: true,
      scope: "all",
      total: 7,
      campaigns: [
        {
          summary: {
            id: "c-alpha-run", status: "running", objective: "接入阿尔法审计数据", workspaceId: "ws-alpha", stage: "execute", topology: "mapReduce",
            supervisor: { sessionId: "sess-alpha", agent: "alpha-lead" }, units: "1/3", acceptedUnits: 1, totalUnits: 3, nodes: 2,
            pendingApprovals: 2, openQuestions: 1, deferred: ["u2"], reports: { total: 7, pending: 2, failed: 1 }, tokens: { input: 1200, output: 300 },
            updatedAt: "2026-12-17T08:00:00.000Z",
          },
          detail: {},
        },
        {
          summary: {
            id: "c-alpha-blocked", status: "blocked", objective: "受阻的合规复核", workspaceId: "ws-alpha", stage: "verify", topology: "serialWorkflow",
            supervisor: { sessionId: "sess-alpha", agent: "alpha-lead" }, units: "0/2", acceptedUnits: 0, totalUnits: 2, nodes: 1,
            pendingApprovals: 1, openQuestions: 2, deferred: ["u1", "u3"], reports: { total: 2, pending: 1, failed: 0 }, tokens: { input: 100, output: 20 },
            blocked: { code: "awaiting-human", reason: "等待审批预算", nodeId: "u1", at: "2026-12-17T07:10:00.000Z" },
            updatedAt: "2026-12-17T07:00:00.000Z",
          },
          detail: {},
        },
        {
          summary: {
            id: "c-alpha-rej", status: "blocked", objective: "被验收退回的整改任务", workspaceId: "ws-alpha", stage: "verify", topology: "serialWorkflow",
            supervisor: { sessionId: "sess-alpha", agent: "alpha-lead" }, units: "0/1", acceptedUnits: 0, totalUnits: 1, nodes: 1,
            blocked: { code: "verification_rejected", reason: "独立验收未通过：证据 hash 不一致需要补充材料", at: "2026-12-17T06:30:00.000Z" },
            updatedAt: "2026-12-17T06:40:00.000Z",
          },
          detail: {},
        },
        {
          summary: {
            id: "c-alpha-done", status: "completed", objective: "已结束的阿尔法迁移", workspaceId: "ws-alpha", stage: "done", topology: "single",
            supervisor: { sessionId: "sess-alpha", agent: "alpha-lead" }, units: "2/2", acceptedUnits: 2, totalUnits: 2, nodes: 3,
            pendingApprovals: 9, openQuestions: 9, deferred: ["u9"], reports: { total: 3, pending: 0, failed: 0 }, tokens: { input: 400, output: 100 },
            updatedAt: "2026-12-16T09:00:00.000Z",
          },
          detail: {},
        },
        {
          summary: {
            id: "c-beta-run", status: "running", objective: "贝塔接入", workspaceId: "ws-beta", supervisor: { sessionId: "sess-beta", agent: "beta-lead" },
            units: "0/1", acceptedUnits: 0, totalUnits: 1, nodes: 0, pendingApprovals: 0, openQuestions: 0, updatedAt: "2026-12-17T06:00:00.000Z",
          },
          detail: {},
        },
        {
          summary: {
            id: "c-gamma-run", status: "blocked", objective: "伽马受阻任务", workspaceId: "ws-gamma", supervisor: { sessionId: "sess-gamma", agent: "gamma-lead" },
            units: "0/4", acceptedUnits: 0, totalUnits: 4, nodes: 1, pendingApprovals: 500, openQuestions: 400, deferred: ["g1", "g3"],
            blocked: { code: "awaiting-human", reason: "等待用户放行", nodeId: "g-u1", at: "2026-12-17T05:30:00.000Z" },
            reports: { total: 11, pending: 4, failed: 2 }, tokens: { input: 9000, output: 100 }, updatedAt: "2026-12-17T05:00:00.000Z",
          },
          detail: {},
        },
        {
          summary: {
            id: "c-orphan", status: "blocked", objective: "未归口任务", workspaceId: "ws-orphan", supervisor: { sessionId: "sess-orphan", agent: "orphan-lead" },
            units: "0/1", pendingApprovals: 777, openQuestions: 888, deferred: ["o1", "o2", "o3", "o4"],
            blocked: { code: "awaiting-human", reason: "孤立阻塞" }, reports: { total: 99, pending: 50, failed: 9 }, updatedAt: "2026-12-17T04:00:00.000Z",
          },
          detail: {},
        },
      ],
      projectOwners: {
        workspaces: [
          {
            workspaceId: "ws-alpha", mode: "session", generation: 2, epoch: 3,
            primary: {
              projectOwnerId: "project-owner-alpha", sessionId: "sess-alpha", name: "阿尔法", role: "primary", state: "active", objective: "负责阿尔法事业群交付",
              occupancy: { state: "busy", busyForMs: 120000, busyMsToday: 600000, nudgesToday: 1 }, createdAt: "2026-12-10T00:00:00.000Z", lastSeenAt: "2026-12-17T08:00:00.000Z",
            },
            tempCandidates: [
              { projectOwnerId: "project-owner-alpha-temp", sessionId: "sess-alpha-temp", name: "临时甲", state: "active", scope: "仅限夜间值守", objective: "夜间值班", expiresAt: "2026-12-31T00:00:00.000Z", createdAt: "2026-12-17T00:00:00.000Z" },
            ],
            ended: [
              { role: "primary", state: "revoked", projectOwnerId: "project-owner-alpha-old", sessionId: "sess-alpha-old", name: "前任阿尔法", createdAt: "2026-11-01T00:00:00.000Z", expiresAt: "2026-11-20T00:00:00.000Z", occupancy: { state: "idle" } },
            ],
          },
          {
            workspaceId: "ws-beta", mode: "session", generation: 1, epoch: 1,
            primary: { projectOwnerId: "project-owner-beta", sessionId: "sess-beta", name: "贝塔", role: "primary", state: "active", objective: "负责贝塔接入", occupancy: { state: "unknown" }, createdAt: "2026-12-11T00:00:00.000Z" },
            tempCandidates: [], ended: [],
          },
          {
            workspaceId: "ws-gamma", mode: "session", generation: 1, epoch: 1,
            primary: { projectOwnerId: "project-owner-gamma", sessionId: "sess-gamma", name: "伽马", role: "primary", state: "active", occupancy: { state: "unavailable" }, createdAt: "2026-12-12T00:00:00.000Z" },
            tempCandidates: [], ended: [],
          },
        ],
      },
      duty: {
        counts: { "campaign.blocked": 1 },
        total: 5,
        items: [
          { id: "d1", kind: "campaign.blocked", state: "open", campaignId: "c-alpha-run", attempts: 2, createdAt: "2026-12-17T07:30:00.000Z", dueAt: "2026-12-17T09:30:00.000Z" },
          { id: "d2", kind: "projectOwner.absent", state: "open", campaignId: "c-gamma-run", attempts: 5, createdAt: "2026-12-17T07:40:00.000Z" },
          { id: "d3", kind: "p0.unacked", state: "sent", campaignId: "c-alpha-blocked", attempts: 1, createdAt: "2026-12-17T07:50:00.000Z" },
          { id: "d4", kind: "node.failed", state: "escalated", campaignId: "c-alpha-run", attempts: 3, createdAt: "2026-12-17T06:00:00.000Z" },
          { id: "d5", kind: "projectOwner.absent", state: "escalated", campaignId: "c-gamma-run", attempts: 9, createdAt: "2026-12-17T06:10:00.000Z" },
        ],
      },
      capacity: { effectiveK: 3, inUse: 1, queued: 2 },
      ledger: [
        { seq: 1, at: "2026-12-17T07:00:00.000Z", kind: "campaign.created", hash: "aaaabbbbccccdddd" },
        { seq: 2, at: "2026-12-17T08:00:00.000Z", kind: "node.completed", hash: "1234567890abcdef" },
      ],
      ledgerTotal: 42,
      ledgerLimit: 500,
      verified: true,
      manuals: [],
      archivedSupervisors: {},
      hiddenWorkspaces: { "ws-beta": { hiddenAt: "2026-12-16T00:00:00.000Z", by: "owner:local" } },
    };
    const nodesById = {
      "c-alpha-run": [
        { id: "u1", kind: "unit", title: "采集数据", status: "completed", sessionId: "sess-producer-1", sessionMode: "subagent", model: { provider: "deepseek", model: "deepseek-v4", label: "DeepSeek V4" }, tokens: { input: 100, output: 20 }, durationMs: 12000, evidence: [{ title: "证据一", hash: "abc", bytes: 3 }], artifacts: [], constraintChecks: [{ ok: true }] },
        { id: "u2", kind: "unit", title: "清洗数据", status: "running", sessionId: "sess-producer-2", tokens: { input: 50, output: 10 } },
        { id: "i1", kind: "integrate", title: "集成发布", status: "completed", tokens: { input: 30, output: 5 }, durationMs: 5000 },
        { id: "v1", kind: "verify", title: "独立验收", status: "completed", sessionId: "sess-verifier-1", verification: { acceptedUnitIds: ["u1"], independent: true, checksOk: true }, tokens: { input: 40, output: 8 } },
        { id: "v2", kind: "verify", title: "待定验收", status: "pending", sessionId: "sess-verifier-2", verification: { status: "pending", acceptedUnitIds: ["u2"], independent: true } },
        { id: "a1", kind: "audit", title: "审计扫描", status: "completed", tokens: { input: 10, output: 2 } },
      ],
      "c-alpha-blocked": [{ id: "bu1", kind: "unit", title: "受阻单元", status: "awaiting-human", tokens: { input: 5, output: 1 } }],
      "c-alpha-rej": [],
    };
    return { state, nodesById };
  }

  function w64Fetch(fixture, calls, mutate) {
    const fetch = (url, init) => {
      const raw = String(url);
      const parsed = new URL(raw, "http://127.0.0.1:59219");
      const call = { url: raw, path: parsed.pathname, params: Object.fromEntries(parsed.searchParams.entries()), init: init || {} };
      calls.push(call);
      let body = { ok: true };
      if (/\/api\/state$/.test(parsed.pathname)) body = mutate ? mutate(fixture.state) : fixture.state;
      else if (/\/api\/campaign$/.test(parsed.pathname)) {
        const id = call.params.id;
        if (call.params.lean === "1" && call.params.limit === "200") body = { ok: true, topology: { nodes: fixture.nodesById[id] || [] } };
        else body = { ok: true, campaign: { id: id || "unknown", status: "running", objective: "详情", updatedAt: "2026-12-17T08:00:00.000Z" }, nodes: [], constraints: [], approvals: [], events: [], ledger: [] };
      } else if (/\/api\/models$/.test(parsed.pathname)) body = { ok: true, models: [], overrides: { version: 1, models: {} } };
      else if (/\/api\/manuals$/.test(parsed.pathname)) body = { ok: true, manuals: [] };
      else if (/\/api\/attention$/.test(parsed.pathname)) body = { ok: true, campaigns: [] };
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(body)) });
    };
    fetch.calls = calls;
    return fetch;
  }

  function nodeCalls(calls) {
    return calls.filter((c) => /\/api\/campaign$/.test(c.path) && c.params.lean === "1" && c.params.limit === "200");
  }

  function click(el, ev) {
    assert.ok(el, "要点击的元素不存在");
    const handlers = el.listeners && el.listeners.get ? el.listeners.get("click") : null;
    assert.ok(handlers && handlers.length, "元素没有 click 监听器");
    return handlers[0](ev || {});
  }

  function fireToggle(el) {
    const handlers = el.listeners && el.listeners.get ? el.listeners.get("toggle") : null;
    assert.ok(handlers && handlers.length, "元素没有 toggle 监听器");
    return handlers[0]({});
  }

  function navigate(win, hash) {
    win.location.hash = hash;
  }

  async function bootW64(fixtureMutator) {
    const fixture = w64Fixture();
    if (fixtureMutator) fixtureMutator(fixture);
    const calls = [];
    const fetch = w64Fetch(fixture, calls);
    const booted = bootPanel({ source: instrumentPanelSource(source), panelModel, fetch });
    const container = booted.doc.createElement("div");
    const dispose = booted.panel.mountDock(container, { page: true });
    await flushMicrotasks();
    const hook = booted.win.__acTest;
    hook.render();
    await flushMicrotasks();
    return { ...booted, fixture, calls, container, dispose, hook, root: () => container.firstChild };
  }

  function groupIdOfLink(link) {
    return String(link.getAttribute("href") || "").replace(/^#\/org\//, "");
  }



  async function bootW64At(hash, opts) {
    opts = opts || {};
    const fixture = w64Fixture();
    if (opts.mutate) opts.mutate(fixture);
    const calls = [];
    const fetch = w64Fetch(fixture, calls);
    const booted = bootPanel({ source: instrumentPanelSource(source), panelModel: opts.panelModel || panelModel, fetch });
    booted.win.location.hash = hash;
    const container = booted.doc.createElement("div");
    const dispose = booted.panel.mountDock(container, { page: true });
    await flushMicrotasks();
    const hook = booted.win.__acTest;
    hook.render();
    await flushMicrotasks();
    return { ...booted, fixture, calls, container, dispose, hook, root: () => container.firstChild };
  }





});

// ==================== W65A 人类委托人案头：真实面板 DOM 集成 ====================
describe("W65A 用户案头（真实 DOM：首屏/四桶/复制/确认/时间线）", () => {
  const W65_NOW = Date.now();
  const W65_FUTURE = new Date(W65_NOW + 3 * 3600 * 1000).toISOString();
  const W65_FUTURE2 = new Date(W65_NOW + 5 * 3600 * 1000).toISOString();

  function w65LiveDesk(overrides = {}) {
    const pending = {
      sign: [{ key: "dk-live-sign", campaignId: "c-sign", kind: "approval", itemId: "req-sign", title: "第三个线上发布", whyCode: "irreversible-sign", risk: "r3", deadline: W65_FUTURE, actionable: true }],
      ack: [{ key: "dk-live-ack", campaignId: "c-385", kind: "ack", itemId: "rep-385", reportId: "rep-385", title: "交付验收演示", whyCode: "p0-ack", ackState: "gate-blocked", requiresAck: true, escalated: true, ackUnblocks: true, deadline: W65_FUTURE, actionable: true }],
      decide: [
        { key: "dk-live-app", campaignId: "c-app", kind: "approval", itemId: "req-2", title: "第二个普通审批", whyCode: "approval-pending", risk: "r2", deadline: W65_FUTURE2, actionable: true },
        { key: "dk-live-q", campaignId: "c-q", kind: "question", itemId: "q-1", title: "普通问题", whyCode: "question-open", reversible: true, canConversationDraft: true, deadline: W65_FUTURE2, actionable: true, options: [{ label: "通过方案", value: "approve" }, { label: "撤回方案", value: "abandon" }] },
      ],
      accept: [{ key: "dk-live-acc", campaignId: "c-del", kind: "accept", itemId: "delivery", title: "待验收交付", whyCode: "delivery-pending", deadline: null, deliveredAt: new Date(W65_NOW - 600000).toISOString(), actionable: true }],
    };
    const recentDecisions = [
      { seq: 50, at: new Date(W65_NOW - 1000).toISOString(), kind: "approval", campaignId: "c-sign", title: "第三个线上发布", result: "approved", actorKind: "human", via: "panel", isHumanDecision: true, risk: "r3" },
      { seq: 49, at: new Date(W65_NOW - 2000).toISOString(), kind: "report", campaignId: "c-385", title: "交付验收演示", result: "acked", actorKind: "human", via: "conversation", isHumanDecision: true },
      { seq: 48, at: new Date(W65_NOW - 3000).toISOString(), kind: "question", campaignId: "c-q", title: "普通问题", result: "revised", actorKind: "human", via: "panel", isHumanDecision: true },
      { seq: 47, at: new Date(W65_NOW - 4000).toISOString(), kind: "delivery", campaignId: "c-del", title: "待验收交付", result: "accepted", actorKind: "human", via: "conversation", isHumanDecision: true },
      { seq: 46, at: new Date(W65_NOW - 5000).toISOString(), kind: "approval", campaignId: "c-old", title: "旧记录标题", result: "approved", actorKind: "human", via: "legacy", isHumanDecision: true },
      { seq: 45, at: new Date(W65_NOW - 6000).toISOString(), kind: "approval", campaignId: "c-self", title: "不应出现的自决", result: "approved", actorKind: "projectOwner", via: "self", isHumanDecision: false },
    ];
    const d = Object.assign({
      version: 1, ready: true, generatedAt: new Date(W65_NOW - 1000).toISOString(), scope: "all",
      pending, counts: { sign: 1, ack: 1, decide: 2, accept: 1, actionable: 5 }, recentDecisions,
      recentLimit: 30, recentHasMore: true, scannedSeq: 80, totalScanned: 80,
    }, overrides);
    if (overrides.pending) d.pending = Object.assign({}, pending, overrides.pending);
    if (overrides.counts) d.counts = overrides.counts;
    if (overrides.recentDecisions) d.recentDecisions = overrides.recentDecisions;
    return d;
  }

  function w65LiveState(desk, extra = {}) {
    return Object.assign({
      campaigns: [
        { summary: { id: "c-sign", status: "running", units: "1/2", objective: "第三个线上发布", pendingApprovals: 1, updatedAt: new Date(W65_NOW).toISOString() }, detail: {} },
        { summary: { id: "c-q", status: "running", units: "1/2", objective: "普通问题", openQuestions: 1, updatedAt: new Date(W65_NOW).toISOString() }, detail: {} },
      ],
      duty: { items: [] },
      ledger: [],
      decisionDesk: desk,
    }, extra);
  }

  function w65FallbackState(overrides = {}) {
    return Object.assign({
      campaigns: [{ summary: { id: "c-one", status: "running", units: "1/2", objective: "上线发布窗口", pendingApprovals: 2, openQuestions: 1, updatedAt: new Date(W65_NOW).toISOString() }, detail: {} }],
      duty: { items: [] },
      ledger: [
        { seq: 11, at: new Date(W65_NOW - 1000).toISOString(), kind: "approval.granted", campaignId: "c-one", payload: { actor: { kind: "human" }, risk: "r2", scope: "secret-scope" } },
        { seq: 12, at: new Date(W65_NOW - 2000).toISOString(), kind: "question.answered", campaignId: "c-one", payload: { by: "human", effect: "revise", answer: "secret-answer" } },
        { seq: 13, at: new Date(W65_NOW - 3000).toISOString(), kind: "approval.self-decided", campaignId: "c-one", payload: { approver: "supervisor", selfDecided: true } },
      ],
    }, overrides);
  }

  const w65AttentionDetail = {
    id: "c-one", status: "running", objective: "上线发布窗口",
    approvals: [
      { requestId: "req-r3", action: "deploy", scope: "生产发布", risk: "r3", state: "pending", expiresAt: W65_FUTURE, actionable: true },
      { requestId: "req-r2", action: "write", scope: "普通写", risk: "r2", state: "pending", expiresAt: W65_FUTURE2, actionable: true },
    ],
    questions: [
      { id: "q-1", kind: "choice", text: "选哪个方案？", reversible: true, state: "open", expiresAt: W65_FUTURE2, actionable: true, options: [{ id: "approve", label: "通过方案" }, { id: "revise", label: "修订" }] },
      { id: "q-r3", kind: "risk", text: "不可逆发布确认", reversible: false, state: "open", expiresAt: W65_FUTURE, actionable: true, options: [{ id: "approve", label: "放行" }] },
    ],
    reports: [],
  };

  function w65Fetch(config) {
    const calls = [];
    const fetch = function (url, init) {
      const method = (init && init.method) || "GET";
      let body = null;
      if (init && init.body) { try { body = JSON.parse(init.body); } catch (e) { body = init.body; } }
      const rec = { url: String(url), method, body };
      calls.push(rec);
      const u = new URL(String(url), "http://127.0.0.1");
      let status = 200;
      let payload = { ok: true };
      if (/\/api\/state$/.test(u.pathname)) {
        payload = typeof config.state === "function" ? config.state(calls) : config.state;
      } else if (/\/api\/campaign$/.test(u.pathname)) {
        const id = u.searchParams.get("id") || "";
        if (u.searchParams.get("limit") === "1") {
          const details = config.attentionDetails || {};
          payload = { campaign: details[id] || (config.fallbackDetail ? config.fallbackDetail(id) : null) };
        } else {
          const d = config.campaigns && config.campaigns[id];
          payload = { campaign: Object.assign({ id, status: "running", objective: "任务详情", events: [], nodes: [], approvals: [], questions: [], reports: [] }, d || {}) };
        }
      } else if (/\/api\/reports\/ack$/.test(u.pathname)) {
        const handler = config.ack;
        if (typeof handler === "function") {
          const r = handler(rec, body, calls);
          if (r && typeof r === "object" && (("status" in r) || ("body" in r))) { status = r.status || 200; payload = r.body !== undefined ? r.body : { ok: true }; }
          else { payload = r === undefined ? { ok: true } : r; }
        } else {
          payload = { ok: true, alreadyAcked: false };
        }
        rec.responseStatus = status;
      } else if (/\/api\/control$/.test(u.pathname)) {
        payload = { ok: true };
      }
      if (payload && typeof payload.then === "function") {
        return payload.then((resolved) => {
          const txt = typeof resolved === "string" ? resolved : JSON.stringify(resolved);
          return { ok: status >= 200 && status < 300, status, text: () => Promise.resolve(txt) };
        });
      }
      const text = typeof payload === "string" ? payload : JSON.stringify(payload);
      return Promise.resolve({ ok: status >= 200 && status < 300, status, text: () => Promise.resolve(text) });
    };
    fetch.calls = calls;
    return fetch;
  }

  async function w65Settle() {
    for (let i = 0; i < 8; i += 1) await flushMicrotasks();
  }

  async function w65Mount(config, opts = {}) {
    const fetch = w65Fetch(config);
    const booted = mountPagePanel(Object.assign({ source: instrumentPanelSource(source), panelModel, fetch, initialHash: opts.initialHash || "#/decisions" }, opts));
    await w65Settle();
    return Object.assign({}, booted, { calls: fetch.calls, hook: booted.win.__acTest });
  }

  function w65Click(el) {
    assert.ok(el, "找不到可点击元素");
    const list = el.listeners && typeof el.listeners.get === "function" ? (el.listeners.get("click") || []) : [];
    let prevented = false;
    const ev = { type: "click", target: el, currentTarget: el, preventDefault() { prevented = true; } };
    for (const fn of list.slice()) fn.call(el, ev);
    return prevented;
  }

  function w65Key(el, type, key) {
    assert.ok(el, "找不到键盘目标元素");
    const list = el.listeners && typeof el.listeners.get === "function" ? (el.listeners.get(type) || []) : [];
    let prevented = false;
    const ev = { type, key, target: el, currentTarget: el, preventDefault() { prevented = true; } };
    for (const fn of list.slice()) fn.call(el, ev);
    return prevented;
  }

  function w65Card(root, key) {
    return root.querySelector('.ac-desk-card[data-desk-key="' + key + '"]');
  }

  // 测试用 FakeElement 的选择器不支持后代组合（token 被扁平匹配），这里显式分层查询。
  function w65Desk(root) { return root.querySelector(".ac-desk"); }
  function w65Part(root, cls) { return w65Desk(root).querySelector("." + cls); }
  function w65DeskEmpty(root, partCls) {
    const part = w65Part(root, partCls);
    return part ? part.querySelector(".ac-desk-empty") : null;
  }
  function w65RecentItems(root) {
    return w65Part(root, "ac-desk-recent").querySelectorAll(".ac-desk-recent-item");
  }
  function w65VisibleText(node) {
    if (!node) return "";
    if (node.nodeType === 1 && node.tagName === "PRE") return "";
    if (node.nodeType !== 1) return node._text || "";
    return String(node._text || "") + node.childNodes.map((c) => w65VisibleText(c)).join("");
  }


  test("live 首屏四桶：直接展开卡片、无嵌套折叠；汇报/问题卡只走面板动作；不把原始 campaignId 放进可见标题或 data-*/title/aria-label", async () => {
    const state = w65LiveState(w65LiveDesk());
    const h = await w65Mount({ state });
    const root = h.root;
    const cards = root.querySelectorAll(".ac-desk-card");
    assert.equal(cards.length, 5);
    const order = cards.map((c) => c.getAttribute("data-desk-bucket"));
    assert.deepEqual(order, ["sign", "ack", "decide", "decide", "accept"], "sign→ack→decide→accept");
    assert.equal(root.querySelectorAll(".ac-desk details").length, 0, "案头卡无折叠");
    assert.equal(cards[0].getAttribute("data-desk-key"), "dk-live-sign");
    assert.equal(cards[0].getAttribute("data-desk-kind"), "approval");
    assert.equal(cards[1].getAttribute("data-desk-kind"), "ack");
    assert.equal(cards[2].getAttribute("data-desk-kind"), "approval");
    assert.equal(cards[3].getAttribute("data-desk-kind"), "question");
    assert.equal(cards[4].getAttribute("data-desk-kind"), "accept");
    assert.equal(Number(h.hook.dock.deskLastModel.counts.actionable), 5, "案头 actionable 计数=5（旧页签删除后不再靠 tab 显示）");
    // R3 审批：无模板、无复制/确认按钮
    const sign = w65Card(root, "dk-live-sign");
    assert.equal(sign.querySelectorAll(".ac-desk-reply").length, 0);
    assert.equal(sign.querySelectorAll('[data-action="copy-reply"]').length, 0);
    assert.equal(sign.querySelectorAll('[data-action="ack-report"]').length, 0);
    const signBtn = sign.querySelector('[data-action="open-approval"]');
    assert.equal(signBtn.textContent, "去面板签字");
    assert.ok(sign.textContent.includes("期限"));
    // P0 ack：只保留面板确认已读 + 看任务；无复制回复/pre/发到会话提示；已升级/已停批标签
    const ack = w65Card(root, "dk-live-ack");
    assert.ok(ack.textContent.includes("已升级"));
    assert.ok(ack.textContent.includes("已停批"));
    assert.ok(ack.textContent.includes("确认后引擎将清除该汇报闸门并续跑"));
    assert.equal(ack.querySelector(".ac-desk-hint"), null, "不再显示发到会话提示");
    assert.equal(ack.querySelector("pre"), null, "不再渲染复制模板");
    assert.equal(ack.querySelectorAll('[data-action="copy-reply"]').length, 0);
    assert.deepEqual(ack.querySelector(".ac-desk-actions").querySelectorAll("button").map((b) => b.textContent), ["面板确认已读", "看任务"]);
    assert.equal(ack.textContent.includes("cluster_report_ack"), false);
    for (const b of ack.querySelectorAll("button")) {
      assert.equal(b.getAttribute("type"), "button");
      assert.equal(/c-385/.test(b.getAttribute("aria-label") || ""), false);
      assert.equal(/c-385/.test(b.getAttribute("title") || ""), false);
    }
    // 普通审批：不复制、不发问模板
    const app = w65Card(root, "dk-live-app");
    assert.equal(app.querySelectorAll("pre").length, 0);
    assert.deepEqual(app.querySelectorAll("button").map((b) => b.textContent), ["去批准"]);
    assert.equal(app.textContent.includes("cluster_answer"), false);
    // 普通问题：只保留「去面板回答」；无选项复制草稿/复制按钮/自由文本输入
    const q = w65Card(root, "dk-live-q");
    assert.equal(q.querySelector("pre"), null);
    assert.equal(q.querySelector(".ac-desk-hint"), null);
    assert.equal(q.querySelectorAll('[data-action="copy-reply"]').length, 0);
    assert.deepEqual(q.querySelectorAll("button").map((b) => b.textContent), ["去面板回答"]);
    assert.equal(q.querySelectorAll('[data-action="open-question"]').length, 1);
    assert.equal(q.querySelectorAll("textarea, input").length, 0);
    assert.equal(q.textContent.includes("通过方案") || q.textContent.includes("撤回方案"), false, "选项草稿不再上屏");
    assert.equal(q.textContent.includes("cluster_answer"), false);
    // accept：看证据/回项目负责人会话、通过拒绝草稿、原因输入；无自动验收按钮
    const acc = w65Card(root, "dk-live-acc");
    assert.ok(acc.textContent.includes("带前提草稿 · 面板暂无验收按钮；草稿不会自动提交，请按当前公开流程处理。"));
    const accPres = acc.querySelectorAll("pre.ac-desk-reply");
    assert.equal(accPres[0].textContent, "验收通过 c-del。");
    assert.equal(accPres[1].textContent, "拒收 c-del。原因：（请补充）");
    assert.equal(acc.querySelector('[data-action="open-delivery"]').textContent, "看证据");
    assert.equal(acc.querySelector('[data-action="open-task"]').textContent, "回项目负责人会话");
    assert.equal(acc.querySelectorAll("input").length, 1);
    assert.equal(acc.querySelectorAll('[data-action="copy-reply"]').length, 2);
    assert.equal(acc.querySelectorAll('[data-action="accept"], [data-action="reject"], [data-action="cluster-accept"]').length, 0, "没有自动提交验收按钮");
    // 不透明 key 与隐私：可见标题/属性不含原始 campaignId；模板 pre 内可以含 ids
    const visibleText = w65VisibleText(root.querySelector(".ac-desk"));
    assert.ok(visibleText.includes("去面板签字") && visibleText.includes("面板确认已读"), "可见文本采集应从真实按钮出发");
    for (const cid of ["c-sign", "c-385", "c-app", "c-q", "c-del"]) assert.equal(visibleText.includes(cid), false, "可见文本（不含 pre 模板）不应出现 " + cid);
    function inspectAttrs(node) {
      for (const [name, value] of node.attributes.entries()) {
        if (node.tagName === "PRE") continue;
        assert.equal(/c-sign|c-385|c-app|c-q|c-del/.test(value), false, "属性 " + name + " 不得带 campaignId");
      }
      for (const child of node.childNodes) if (child.nodeType === 1) inspectAttrs(child);
    }
    inspectAttrs(root.querySelector(".ac-desk"));
    // 时间线主列表只显示人类拍板；默认3条，最新在前；非人类自决不出现
    let items = w65RecentItems(root);
    assert.equal(items.length, 3);
    assert.deepEqual(items.map((el) => el.getAttribute("data-desk-recent-seq")), ["50", "49", "48"]);
    assert.equal(root.querySelector(".ac-desk-recent").textContent.includes("不应出现的自决"), false);
    assert.equal(root.querySelectorAll(".ac-desk-recent time").length >= 0, true);
    const first = items[0];
    assert.match(first.querySelector(".ac-desk-recent-time").textContent, /^\d{2}:\d{2}$/);
    assert.equal(first.querySelector(".ac-desk-recent-title").textContent, "第三个线上发布");
    assert.ok(first.textContent.includes("批准"));
    assert.ok(first.textContent.includes("人类"));
    assert.ok(first.textContent.includes("面板"));
    assert.ok(items[1].textContent.includes("已确认 P0 汇报"));
    assert.ok(items[1].textContent.includes("会话回执"));
    assert.ok(items[2].textContent.includes("要求调整"));
    // 展开更多：每次 +7 到 total（这里 total=5）
    const more = root.querySelector('[data-action="desk-more-recent"]');
    assert.ok(more);
    w65Click(more);
    items = w65RecentItems(root);
    assert.equal(items.length, 5);
    assert.deepEqual(items.map((el) => el.getAttribute("data-desk-recent-seq")), ["50", "49", "48", "47", "46"]);
    assert.ok(root.querySelector(".ac-desk-recent").textContent.includes("旧记录"), "legacy 来源如实标旧记录");
    assert.ok(root.querySelector(".ac-desk-recent").textContent.includes("验收通过"));
    assert.ok(root.querySelector(".ac-desk-recent").textContent.includes("拒收") === false);
    assert.equal(root.querySelector('[data-action="desk-more-recent"]'), null, "到 total 后不再显示展开");
    assert.ok(root.querySelector(".ac-desk-recent").textContent.includes("仅显示最近 30 条拍板记录"), "hasMore 表示还有更早记录，并非无记录");
    // 时间线不展示敏感正文/全文（live title 截断由模型保证）
    h.dispose();
  });

  test("已过期仍未确认的 P0（unacked / 旧格式）仍显示面板确认按钮，只把期限标为已过期", async () => {
    const expiredDesk = w65LiveDesk({
      pending: {
        sign: [], decide: [], accept: [],
        ack: [
          { key: "dk-expired-1", campaignId: "c-385", kind: "ack", itemId: "rep-1797510984377", reportId: "rep-1797510984377", title: "任务收口", whyCode: "p0-ack", ackState: "unacked", requiresAck: false, escalated: true, ackUnblocks: false, deadline: "2026-12-17T13:06:24.377Z", actionable: true },
          { key: "dk-expired-2", campaignId: "c-386", kind: "ack", itemId: "rep-old", reportId: "rep-old", title: "旧格式汇报", whyCode: "p0-ack", ackState: null, requiresAck: false, escalated: false, ackUnblocks: false, deadline: "2026-12-16T00:00:00.000Z", actionable: true },
        ],
      },
      counts: { sign: 0, ack: 2, decide: 0, accept: 0, actionable: 2 },
      recentDecisions: [],
    });
    const h = await w65Mount({ state: w65LiveState(expiredDesk) });
    const root = h.root;
    const first = w65Card(root, "dk-expired-1");
    const second = w65Card(root, "dk-expired-2");
    assert.ok(first && second, "过期 P0 卡不得被模型过滤掉");
    assert.equal(first.querySelector("pre"), null, "不再渲染复制模板");
    assert.equal(first.querySelectorAll('[data-action="copy-reply"]').length, 0);
    assert.deepEqual(first.querySelector(".ac-desk-actions").querySelectorAll("button").map((b) => b.textContent), ["面板确认已读", "看任务"]);
    assert.equal(second.querySelector("pre"), null);
    assert.ok(second.querySelector('[data-action="ack-report"]'));
    assert.equal(second.querySelector('[data-action="copy-reply"]'), null);
    assert.equal(first.textContent.includes("cluster_report_ack") || second.textContent.includes("cluster_report_ack"), false);
    // 卡片上照样标出已过期（只是不隐藏补确认入口）
    const allText = first.textContent + " " + second.textContent;
    assert.ok(allText.includes("已过期"), "过期状态仍需在卡面提示");
    h.dispose();
  });

  test("空态：live ready 安静一句话；fallback 限定最近100条窗口；加载中不误报 0", async () => {
    const liveEmpty = w65LiveDesk({ pending: { sign: [], ack: [], decide: [], accept: [] }, counts: { sign: 0, ack: 0, decide: 0, accept: 0, actionable: 0 }, recentDecisions: [], recentHasMore: false, totalScanned: 0, scannedSeq: 0 });
    const a = await w65Mount({ state: w65LiveState(liveEmpty) });
    assert.equal(a.root.querySelectorAll(".ac-desk-card").length, 0);
    assert.equal(w65DeskEmpty(a.root, "ac-desk-pending").textContent, "现在没有需要你拍板的事。项目负责人在自主推进，有新的签字或汇报会出现在这里。");
    assert.equal(w65DeskEmpty(a.root, "ac-desk-recent").textContent, "还没有可显示的拍板记录");
    assert.equal(/最近 100 条|最近100条/.test(a.root.querySelector(".ac-desk").textContent), false, "live ready 不写 last100 限定");
    assert.equal(Number(a.hook.dock.deskLastModel.counts.actionable), 0, "零计数不得显示陈旧正数徽标");
    a.dispose();

    const fb = await w65Mount({ state: w65FallbackState({ campaigns: [], ledger: [] }), attentionDetails: {} });
    assert.equal(w65DeskEmpty(fb.root, "ac-desk-pending").textContent, "现在没有需要你拍板的事。项目负责人在自主推进，有新的签字或汇报会出现在这里。");
    assert.equal(w65DeskEmpty(fb.root, "ac-desk-recent").textContent, "还没有可显示的拍板记录（当前仅统计最近 100 条账本事件）");
    fb.dispose();

    const loading = await w65Mount({ state: new Promise(() => {}) });
    assert.ok(w65Desk(loading.root).querySelector(".ac-desk-loading"));
    assert.equal(loading.root.querySelectorAll(".ac-desk-card").length, 0);
    assert.equal(w65DeskEmpty(loading.root, "ac-desk-recent"), null, "加载中不写空时间线");
    loading.dispose();
  });

  test("fallback：从 attention/duty/ledger 组装四桶，审批明细缺失如实提示；不伪造 live", async () => {
    const state = w65FallbackState({
      campaigns: [
        { summary: { id: "c-one", status: "running", units: "1/2", objective: "上线发布窗口", pendingApprovals: 2, openQuestions: 1, updatedAt: new Date(W65_NOW).toISOString() }, detail: {} },
        { summary: { id: "c-385", status: "blocked", units: "2/2", objective: "交付验收演示", pendingApprovals: 0, updatedAt: new Date(W65_NOW).toISOString() }, detail: { blocked: { code: "REPORT_GATE", reason: "等待用户确认 P0 汇报" }, reports: [{ reportId: "rep-385", kind: "p0", ackState: "gate-blocked", requiresAck: true, ackDeadline: W65_FUTURE }] } },
      ],
      duty: { items: [
        { campaignId: "c-385", kind: "p0.unacked", state: "escalated", payload: { reportId: "rep-385", ackDeadline: W65_FUTURE } },
        { campaignId: "c-385", kind: "p0.unacked", state: "acked", payload: { reportId: "rep-old-acked" } },
      ] },
    });
    const h = await w65Mount({ state, attentionDetails: { "c-one": w65AttentionDetail } });
    const root = h.root;
    const cards = root.querySelectorAll(".ac-desk-card");
    const buckets = cards.map((c) => [c.getAttribute("data-desk-bucket"), c.querySelector(".ac-desk-card-title").textContent]);
    assert.ok(buckets.some(([b]) => b === "sign"));
    assert.ok(buckets.some(([b, t]) => b === "ack" && t === "交付验收演示"));
    assert.ok(buckets.some(([b, t]) => b === "decide" && t === "上线发布窗口"));
    assert.equal(buckets.some(([b, t]) => b === "accept"), false);
    assert.equal(root.querySelectorAll(".ac-desk-card").length, 5, "sign 2（R3 审批+不可逆问题）+ ack 1 + decide 2（普通审批+可逆问题）= 5");
    // 回退的 P0 卡：只渲染当前未确认的 rep-385，不渲染已确认的 rep-old-acked
    const ack = root.querySelector('.ac-desk-card[data-desk-bucket="ack"]');
    assert.ok(ack.textContent.includes("已升级"));
    assert.ok(ack.textContent.includes("已停批"));
    assert.equal(ack.querySelector("pre"), null, "汇报确认不再渲染复制模板");
    assert.equal(ack.querySelectorAll('[data-action="copy-reply"]').length, 0);
    assert.deepEqual(ack.querySelector(".ac-desk-actions").querySelectorAll("button").map((b) => b.textContent), ["面板确认已读", "看任务"]);
    assert.equal(ack.textContent.includes("cluster_report_ack"), false);
    // 回退的普通问题：只保留去面板回答；R3 签字问题同样无模板
    const qCard = root.querySelectorAll('.ac-desk-card[data-desk-bucket="decide"]').find((c) => c.getAttribute("data-desk-kind") === "question");
    assert.ok(qCard);
    assert.equal(qCard.querySelector("pre"), null);
    assert.equal(qCard.querySelectorAll('[data-action="copy-reply"]').length, 0);
    assert.deepEqual(qCard.querySelectorAll("button").map((b) => b.textContent), ["去面板回答"]);
    assert.equal(qCard.textContent.includes("cluster_answer"), false);
    const signQs = root.querySelectorAll('.ac-desk-card[data-desk-bucket="sign"][data-desk-kind="question"]');
    assert.ok(signQs.length >= 1);
    for (const sq of signQs) {
      assert.equal(sq.querySelectorAll("pre").length, 0);
      assert.deepEqual(sq.querySelectorAll("button").map((b) => b.textContent), ["去面板签字"]);
    }
    // 回退时间线：只显示人类拍板，带窗口限定；来自 ledger 旧路径 via=panel
    const recent = root.querySelector(".ac-desk-recent");
    assert.ok(recent.textContent.includes("当前仅统计最近 100 条账本事件"));
    const recItems = recent.querySelectorAll(".ac-desk-recent-item");
    assert.equal(recItems.length, 2);
    assert.equal(recent.textContent.includes("secret-answer"), false);
    assert.equal(recent.textContent.includes("secret-scope"), false);
    assert.equal(recent.textContent.includes("项目负责人自决"), false, "self-decided 不进主列表");
    // 标题来自 state.campaigns 摘要而非 attention 里的全文/原始 id
    assert.equal(w65Part(root, "ac-desk-recent").querySelector(".ac-desk-recent-title").textContent, "上线发布窗口");
    const visible = w65VisibleText(root.querySelector(".ac-desk"));
    assert.equal(/c-385|c-one/.test(visible), false, "可见区不出现原始 campaignId（仅 pre 模板内允许）");
    h.dispose();
  });

  test("fallback 审批明细缺失：不伪造可批按钮，提示去待决策/项目负责人查看全部", async () => {
    const state = w65FallbackState({ ledger: [] });
    const h = await w65Mount({ state, attentionDetails: {} });
    // attentionDetail 缺失时 loadAttentionCampaign 返回 {campaign:null,error}，attentionEntryCount 为 0 但 error 保留
    const root = h.root;
    const desk = root.querySelector(".ac-desk");
    assert.ok(desk.textContent.includes("待决策明细") || desk.textContent.includes("未返回") || desk.textContent.includes("部分")) === false ? false : true;
    assert.equal(root.querySelectorAll(".ac-desk-card").length, 0, "明细缺失不得编造审批卡/按钮");
    // 直接注入 attention 错误形态，覆盖 notices.approvalDetailMissing 的 UI 提示
    h.hook.dock.attention = { items: [{ campaign: null, summary: { id: "c-one", objective: "上线发布窗口" }, error: "明细缺失" }], loading: false, error: null, loadedAt: Date.now() };
    h.hook.render();
    const txt = w65Part(root, "ac-desk-pending").textContent;
    assert.ok(txt.includes("部分审批明细未返回") || txt.includes("待决策明细加载失败"), "应提示明细缺失而非安静空态：" + txt);
    h.dispose();
  });
  function w65Input(el, value) {
    el.value = value;
    const list = el.listeners && typeof el.listeners.get === "function" ? (el.listeners.get("input") || []) : [];
    const ev = { type: "input", target: el, currentTarget: el };
    for (const fn of list.slice()) fn.call(el, ev);
  }

  function w65PostPaths(calls, re) {
    return calls.filter((c) => c.method === "POST" && re.test(c.url));
  }

  function w65Notice(root) {
    const el = root.querySelector(".ac-notice");
    return el ? el.textContent : "";
  }

  test("复制三路径：clipboard 成功；拒绝/缺失回退 execCommand；两者失败选中 pre 并如实提示手动复制", async () => {
    // 0. 汇报确认/问题卡已无复制入口；仅验收带前提人类自然语言草稿保留复制
    {
      const h = await w65Mount({ state: w65LiveState(w65LiveDesk()) });
      assert.equal(w65Card(h.root, "dk-live-ack").querySelector('[data-action="copy-reply"]'), null);
      assert.equal(w65Card(h.root, "dk-live-q").querySelector('[data-action="copy-reply"]'), null);
      h.dispose();
    }
    // A. navigator.clipboard.writeText resolve
    {
      const h = await w65Mount({ state: w65LiveState(w65LiveDesk()) });
      const copied = [];
      h.win.navigator.clipboard = { writeText(text) { copied.push(text); return Promise.resolve(); } };
      const acc = w65Card(h.root, "dk-live-acc");
      const btns = acc.querySelectorAll('[data-action="copy-reply"]');
      assert.equal(btns.length, 2);
      w65Click(btns[0]);
      await w65Settle();
      assert.deepEqual(copied, ["验收通过 c-del。"]);
      assert.equal(w65Card(h.root, "dk-live-acc").querySelectorAll('[data-action="copy-reply"]')[0].textContent, "已复制");
      assert.equal(w65Notice(h.root), "已复制，请粘贴回项目负责人会话");
      assert.match(h.root.querySelector(".ac-notice").className, /ac-notice-ok/);
      h.dispose();
    }
    // B. clipboard 拒绝 → execCommand fallback 成功（不留下临时 textarea）
    {
      const h = await w65Mount({ state: w65LiveState(w65LiveDesk()) });
      let attempts = 0;
      let execTexts = [];
      h.win.navigator.clipboard = { writeText() { attempts += 1; return Promise.reject(new Error("denied")); } };
      h.doc.execCommand = function (cmd) {
        assert.equal(cmd, "copy");
        const area = h.doc.body.querySelector("textarea");
        execTexts.push(area ? area.value : null);
        return true;
      };
      const acc = w65Card(h.root, "dk-live-acc");
      w65Click(acc.querySelector('[data-action="copy-reply"]'));
      await w65Settle();
      assert.equal(attempts, 1);
      assert.deepEqual(execTexts, ["验收通过 c-del。"]);
      assert.equal(h.doc.body.querySelector("textarea"), null, "fallback 成功后清掉临时 textarea");
      assert.equal(w65Notice(h.root), "已复制，请粘贴回项目负责人会话");
      assert.match(h.root.querySelector(".ac-notice").className, /ac-notice-ok/);
      assert.equal(w65Card(h.root, "dk-live-acc").querySelector('[data-action="copy-reply"]').textContent, "已复制");
      h.dispose();
    }
    // C. 无 clipboard（或拒绝）+ execCommand false → 选中 pre；aria-live 与 notice 提示手动复制，不谎称已复制
    {
      const h = await w65Mount({ state: w65LiveState(w65LiveDesk()) });
      const ranges = [];
      let selectionRemoved = 0;
      let selectionAdded = 0;
      const selection = {
        ranges: [],
        removeAllRanges() { selectionRemoved += 1; this.ranges = []; },
        addRange(r) { selectionAdded += 1; this.ranges.push(r); },
      };
      h.win.getSelection = () => selection;
      h.doc.createRange = function () {
        const range = { node: null, selectNodeContents(node) { this.node = node; ranges.push(this); } };
        return range;
      };
      h.doc.querySelector = function (sel) { return h.doc.documentElement.querySelector(sel); };
      h.win.navigator.clipboard = { writeText() { return Promise.reject(new Error("denied")); } };
      h.doc.execCommand = function () { return false; };
      const acc = w65Card(h.root, "dk-live-acc");
      const acceptTemplate = "验收通过 c-del。";
      w65Click(acc.querySelector('[data-action="copy-reply"]'));
      await w65Settle();
      assert.equal(ranges.length >= 1, true, "应调用 selectNodeContents(pre)");
      const selectedTexts = ranges.map((r) => (r.node ? r.node.textContent : ""));
      assert.equal(selectedTexts.includes(acceptTemplate), true, "被选中的必须是模板 pre 的真实内容");
      assert.ok(selectionRemoved >= 1 && selectionAdded >= 1);
      const again = w65Card(h.root, "dk-live-acc");
      assert.equal(again.querySelector("pre.ac-desk-reply").textContent, acceptTemplate, "失败后模板仍可见可手动复制");
      assert.ok(w65VisibleText(again).includes("请手动复制（已选中，Ctrl/⌘+C）"), "内联 aria-live 状态应提示手动复制");
      const live = again.querySelector(".ac-desk-copy-status");
      assert.equal(live.getAttribute("aria-live"), "polite");
      assert.equal(live.textContent, "请手动复制（已选中，Ctrl/⌘+C）");
      assert.equal(w65Notice(h.root), "请手动复制（已选中）");
      assert.match(h.root.querySelector(".ac-notice").className, /ac-notice-warn/);
      assert.equal(/已复制，请粘贴回项目负责人会话/.test(w65Notice(h.root)), false, "两路都失败不得提示已复制");
      h.dispose();
    }
  });

  test("面板确认已读：请求体/按钮防重/成功后当前卡消失并刷新（含 alreadyAcked），不自动重试或调用 /api/control", async () => {
    // 成功（首次），mock 后端在 quiet 刷新时仍返回旧投影（模拟只读投影短暂滞后），本地不得闪回卡片
    {
      const state = w65LiveState(w65LiveDesk());
      const h = await w65Mount({ state });
      const oldBtn = w65Card(h.root, "dk-live-ack").querySelector('[data-action="ack-report"]');
      assert.equal(oldBtn.textContent, "面板确认已读");
      w65Click(oldBtn);
      // 同步进入 busy：新节点禁用防重复提交；连续点旧按钮也不得发第二次请求
      const busyCard = w65Card(h.root, "dk-live-ack");
      assert.ok(busyCard, "响应前卡片仍在");
      const busyBtn = busyCard.querySelector('[data-action="ack-report"]');
      assert.equal(busyBtn.disabled, true);
      assert.equal(busyBtn.textContent, "确认中…");
      w65Click(oldBtn);
      await w65Settle();
      const posts = w65PostPaths(h.calls, /\/api\/reports\/ack$/);
      assert.equal(posts.length, 1, "只发一次确认请求");
      assert.deepEqual(posts[0].body, { campaignId: "c-385", reportId: "rep-385" });
      assert.equal(w65Card(h.root, "dk-live-ack"), null, "确认成功后当前案头卡消失");
      assert.equal(h.root.querySelectorAll(".ac-desk-card").length, 4);
      assert.equal(Number(h.hook.dock.deskLastModel.counts.actionable), 4);
      assert.ok(w65Notice(h.root).includes("确认不会自动解除任务收口") || w65Notice(h.root).includes("已确认已读"));
      assert.equal(w65PostPaths(h.calls, /\/api\/control/).length, 0, "确认不等同于自动重试");
      const stateGets = h.calls.filter((c) => c.method === "GET" && /\/api\/state/.test(c.url));
      assert.equal(stateGets.length >= 2, true, "成功后安静重拉 state");
      h.dispose();
    }
    // alreadyAcked：同样视为成功并消失，提示此前已确认
    {
      const h = await w65Mount({ state: w65LiveState(w65LiveDesk()), ack: () => ({ status: 200, body: { ok: true, alreadyAcked: true } }) });
      w65Click(w65Card(h.root, "dk-live-ack").querySelector('[data-action="ack-report"]'));
      await w65Settle();
      assert.equal(w65Card(h.root, "dk-live-ack"), null);
      assert.ok(w65Notice(h.root).includes("此前已确认"));
      assert.equal(w65PostPaths(h.calls, /\/api\/control/).length, 0);
      h.dispose();
    }
    // 409 report_not_ackable：提示失效/不可确认，重拉 state，卡片不标已确认，不自动重试
    {
      const h = await w65Mount({
        state: w65LiveState(w65LiveDesk()),
        ack: () => ({ status: 409, body: { ok: false, code: "report_not_ackable", error: "report_not_ackable" } }),
      });
      w65Click(w65Card(h.root, "dk-live-ack").querySelector('[data-action="ack-report"]'));
      await w65Settle();
      const posts = w65PostPaths(h.calls, /\/api\/reports\/ack$/);
      assert.equal(posts.length, 1, "失败不自动重试");
      assert.equal(w65PostPaths(h.calls, /\/api\/control/).length, 0);
      const stateGets = h.calls.filter((c) => c.method === "GET" && /\/api\/state/.test(c.url));
      assert.equal(stateGets.length >= 2, true, "失败后重拉 state 去掉模板/暴露真实状态");
      assert.ok(w65Card(h.root, "dk-live-ack"), "409 不把本地标为已确认");
      const errEl = w65Card(h.root, "dk-live-ack").querySelector(".ac-desk-inline-error");
      assert.ok(errEl && errEl.textContent.includes("失效或不可确认"));
      assert.ok(/失效|不可确认/.test(w65Notice(h.root)));
      assert.equal(w65Card(h.root, "dk-live-ack").querySelector('[data-action="ack-report"]').disabled, false, "失败后按钮恢复可点");
      h.dispose();
    }
    // 500：显示服务端 message，不标已确认、不重试
    {
      const h = await w65Mount({
        state: w65LiveState(w65LiveDesk()),
        ack: () => ({ status: 500, body: { ok: false, error: "服务暂时不可用，请稍后再试" } }),
      });
      w65Click(w65Card(h.root, "dk-live-ack").querySelector('[data-action="ack-report"]'));
      await w65Settle();
      assert.equal(w65PostPaths(h.calls, /\/api\/reports\/ack$/).length, 1);
      assert.equal(w65PostPaths(h.calls, /\/api\/control/).length, 0);
      const card = w65Card(h.root, "dk-live-ack");
      assert.ok(card, "失败保留卡片");
      assert.ok(card.querySelector(".ac-desk-inline-error").textContent.includes("服务暂时不可用，请稍后再试"));
      assert.ok(w65Notice(h.root).includes("服务暂时不可用，请稍后再试"));
      assert.ok(card.querySelector('[data-action="ack-report"]'), "仍可再次手动确认");
      h.dispose();
    }
  });

  test("真实跳转：签字/批准/问题/看任务/看证据/回项目负责人会话都调用现有导航，不伪造动作", async () => {
    const h = await w65Mount({ state: w65LiveState(w65LiveDesk()) });
    const hook = h.hook;
    const back = () => { h.win.location.hash = "#/decisions"; };
    w65Click(w65Card(h.root, "dk-live-sign").querySelector('[data-action="open-approval"]'));
    await w65Settle();
    assert.equal(hook.dock.view, "attention", "去面板签字切到待决策/审批视图");
    assert.equal(hook.dock.supervisorFilter, "all");
    back();
    w65Click(w65Card(h.root, "dk-live-app").querySelector('[data-action="open-approval"]'));
    await w65Settle();
    assert.equal(hook.dock.view, "attention");
    back();
    w65Click(w65Card(h.root, "dk-live-q").querySelector('[data-action="open-question"]'));
    await w65Settle();
    assert.equal(hook.dock.view, "attention");
    back();
    w65Click(w65Card(h.root, "dk-live-ack").querySelector('[data-action="open-task"]'));
    await w65Settle();
    assert.equal(hook.dock.view, "detail");
    assert.equal(hook.dock.selectedId, "c-385", "看任务打开对应任务详情");
    back();
    w65Click(w65Card(h.root, "dk-live-acc").querySelector('[data-action="open-delivery"]'));
    await w65Settle();
    assert.equal(hook.dock.view, "detail");
    assert.equal(hook.dock.selectedId, "c-del", "看证据打开对应任务详情");
    back();
    w65Click(w65Card(h.root, "dk-live-acc").querySelector('[data-action="open-task"]'));
    await w65Settle();
    assert.equal(hook.dock.view, "detail");
    assert.equal(hook.dock.selectedId, "c-del", "回项目负责人会话打开对应任务详情（无伪造会话入口）");
    h.dispose();
  });

  test("验收带前提草稿：拒收原因可输入并清洗/空原因拦截；复制通过草稿/拒收草稿逐字且无自动提交", async () => {
    const h = await w65Mount({ state: w65LiveState(w65LiveDesk()) });
    const copied = [];
    h.win.navigator.clipboard = { writeText(text) { copied.push(text); return Promise.resolve(); } };
    let acc = w65Card(h.root, "dk-live-acc");
    const acceptText = "验收通过 c-del。";
    w65Click(acc.querySelectorAll('[data-action="copy-reply"]')[0]);
    await w65Settle();
    assert.deepEqual(copied, [acceptText]);
    assert.equal(w65Notice(h.root), "已复制，请粘贴回项目负责人会话");
    // 继续保留可复制：成功重绘后新卡片仍在，带前提标签仍在
    acc = w65Card(h.root, "dk-live-acc");
    assert.ok(w65VisibleText(acc).includes("带前提草稿 · 面板暂无验收按钮；草稿不会自动提交，请按当前公开流程处理。"));
    let input = acc.querySelector("input");
    w65Input(input, "预算超支\n需复盘");
    acc = w65Card(h.root, "dk-live-acc");
    assert.equal(acc.querySelectorAll("pre.ac-desk-reply")[1].textContent, "拒收 c-del。原因：预算超支 需复盘");
    assert.equal(acc.querySelectorAll("input").length, 1, "仍只有一个拒收原因输入");
    w65Click(acc.querySelectorAll('[data-action="copy-reply"]')[1]);
    await w65Settle();
    assert.deepEqual(copied, [acceptText, "拒收 c-del。原因：预算超支 需复盘"]);
    assert.equal(w65Notice(h.root), "已复制，请粘贴回项目负责人会话");
    // 重绘后原因仍在内存中恢复
    acc = w65Card(h.root, "dk-live-acc");
    assert.equal(acc.querySelector("input").value, "预算超支\n需复盘");
    assert.equal(acc.querySelectorAll("pre.ac-desk-reply")[1].textContent, "拒收 c-del。原因：预算超支 需复盘");
    // 空白原因：拦截复制并内联提示，不调用 clipboard，不渲染伪造的拒收结论
    input = acc.querySelector("input");
    w65Input(input, "   ");
    const before = copied.length;
    w65Click(acc.querySelectorAll('[data-action="copy-reply"]')[1]);
    await w65Settle();
    assert.equal(copied.length, before, "空原因不得复制");
    acc = w65Card(h.root, "dk-live-acc");
    const statuses = acc.querySelectorAll(".ac-desk-copy-status");
    assert.equal(statuses[1].textContent, "请先填写拒收原因");
    assert.equal(acc.querySelectorAll("pre.ac-desk-reply")[1].textContent, "拒收 c-del。原因：（请补充）");
    assert.equal(w65PostPaths(h.calls, /\/api\/(accept|reject|acceptance)/).length, 0, "面板不提供自动验收端点调用");
    h.dispose();
  });

  test("时间线交互：点击与 Enter/Space 打开对应任务详情；窄屏顺序（待拍板 DOM 在最近拍板之前）", async () => {
    const h = await w65Mount({ state: w65LiveState(w65LiveDesk()) });
    const root = h.root;
    const grid = w65Desk(root).querySelector(".ac-desk-grid");
    const pending = w65Part(root, "ac-desk-pending");
    const recent = w65Part(root, "ac-desk-recent");
    assert.equal(grid.childNodes.length, 2);
    assert.equal(grid.childNodes.indexOf(pending) < grid.childNodes.indexOf(recent), true, "DOM 顺序：待拍板在前（窄屏单列自然在上）");
    w65Click(w65Part(root, "ac-desk-recent").querySelector('[data-action="desk-more-recent"]'));
    let items = w65RecentItems(root);
    assert.equal(items.length, 5);
    w65Click(items[0]);
    await w65Settle();
    assert.equal(h.hook.dock.view, "detail");
    assert.equal(h.hook.dock.selectedId, "c-sign");
    const back = () => { h.win.location.hash = "#/decisions"; };
    back();
    // 展开数量保存在 dock 上，重绘后仍为 5
    items = w65RecentItems(root);
    assert.equal(items.length, 5);
    assert.equal(w65Key(items[1], "keydown", "Enter"), true, "Enter 激活并 preventDefault");
    await w65Settle();
    assert.equal(h.hook.dock.view, "detail");
    assert.equal(h.hook.dock.selectedId, "c-385");
    back();
    items = w65RecentItems(root);
    assert.equal(w65Key(items[2], "keydown", " "), true, "Space 激活并 preventDefault");
    await w65Settle();
    assert.equal(h.hook.dock.view, "detail");
    assert.equal(h.hook.dock.selectedId, "c-q");
    back();
    items = w65RecentItems(root);
    assert.equal(w65Key(items[3], "keydown", "a"), false, "其它按键不触发导航且不拦截默认行为");
    assert.equal(w65Key(items[3], "keydown", "Tab"), false);
    assert.equal(h.hook.dock.view, "attention", "W69：完整案头属于待决策路由");
    h.dispose();
  });

  test("fallback tab 计数与卡片数同口径；fallback 下确认成功也只移除当前卡并保留收口提示", async () => {
    const state = w65FallbackState({
      campaigns: [
        { summary: { id: "c-385", status: "blocked", units: "2/2", objective: "交付验收演示", pendingApprovals: 0, updatedAt: new Date(W65_NOW).toISOString() }, detail: { blocked: { code: "REPORT_GATE", reason: "等待确认" }, reports: [{ reportId: "rep-385", kind: "p0", ackState: "gate-blocked", requiresAck: true, ackDeadline: W65_FUTURE }] } },
        { summary: { id: "c-final", status: "blocked", units: "2/2", objective: "收口仍待续跑", pendingApprovals: 0, updatedAt: new Date(W65_NOW).toISOString() }, detail: { blocked: { code: "finalize_blocked", reason: "待收口" }, reports: [{ reportId: "rep-final", kind: "p0", ackState: "unacked", requiresAck: true, ackDeadline: W65_FUTURE2 }] } },
      ],
      duty: { items: [
        { campaignId: "c-385", kind: "p0.unacked", state: "open", payload: { reportId: "rep-385", ackDeadline: W65_FUTURE } },
        { campaignId: "c-final", kind: "p0.unacked", state: "open", payload: { reportId: "rep-final", ackDeadline: W65_FUTURE2 } },
      ] },
      ledger: [],
    });
    const h = await w65Mount({ state, attentionDetails: {} });
    const root = h.root;
    const cards = root.querySelectorAll(".ac-desk-card");
    assert.equal(cards.length, 2);
    assert.equal(Number(h.hook.dock.deskLastModel.counts.actionable), 2);
    const ackCards = root.querySelectorAll('.ac-desk-card[data-desk-bucket="ack"]');
    assert.equal(ackCards.length, 2, "duty 只返回当前未确认的 P0");
    const gateCard = ackCards.find((c) => c.textContent.includes("交付验收演示"));
    const finalCard = ackCards.find((c) => c.textContent.includes("收口仍待续跑"));
    assert.ok(gateCard && finalCard, "两张汇报确认卡都应可定位");
    for (const c of ackCards) {
      assert.equal(c.querySelector("pre"), null, "汇报确认卡不再渲染复制模板");
      assert.equal(c.querySelectorAll('[data-action="copy-reply"]').length, 0);
      assert.deepEqual(c.querySelector(".ac-desk-actions").querySelectorAll("button").map((b) => b.textContent), ["面板确认已读", "看任务"]);
      assert.equal(c.textContent.includes("cluster_report_ack"), false);
    }
    assert.ok(gateCard.textContent.includes("确认后引擎将清除该汇报闸门并续跑"));
    assert.ok(gateCard.textContent.includes("已停批"));
    assert.ok(finalCard.textContent.includes("确认只记回执，不会自动解封任务"));
    assert.ok(finalCard.textContent.includes("需让项目负责人续跑或重试整单"));
    assert.equal(finalCard.textContent.includes("确认后引擎将清除该汇报闸门并续跑"), false);
    // 确认非闸门的那份：卡消失、计数减 1，但不调用 control retry；同任务若仍 blocked，状态由刷新后的真实投影决定
    w65Click(finalCard.querySelector('[data-action="ack-report"]'));
    await w65Settle();
    const posts = w65PostPaths(h.calls, /\/api\/reports\/ack$/);
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0].body, { campaignId: "c-final", reportId: "rep-final" });
    assert.equal(w65PostPaths(h.calls, /\/api\/control/).length, 0, "确认后不自动 retry");
    assert.equal(root.querySelectorAll(".ac-desk-card").length, 1);
    assert.equal(Number(h.hook.dock.deskLastModel.counts.actionable), 1);
    // 成功的普通回执不显示闸门解封承诺
    assert.equal(/确认后引擎将清除该汇报闸门并续跑/.test(w65Notice(root)), false);
    // 闸门那份仍在，仍显示 ackUnblocks 的真实提示
    const left = root.querySelector('.ac-desk-card[data-desk-bucket="ack"]');
    assert.ok(left.textContent.includes("交付验收演示"));
    assert.ok(left.textContent.includes("确认后引擎将清除该汇报闸门并续跑"));
    assert.equal(left.querySelector("pre"), null);
    h.dispose();
  });


  test("红队回归：fallback 多 P0/净化后的标题与选项只进安全文本；单条确认本地同步报告并移除对应卡，不误伤同单其他 P0", async () => {
    const secretPath = "/Users/alice/company-secret/roadmap.txt";
    const rawToken = "c20261217100941-13d032";
    const state = w65FallbackState({
      campaigns: [
        { summary: { id: "c-multi", status: "blocked", units: "2/2", objective: "任务 " + rawToken + " 清理读取" + secretPath + " 后汇报", pendingApprovals: 0, openQuestions: 0, updatedAt: new Date(W65_NOW).toISOString() }, detail: {
          blocked: { code: "REPORT_GATE", reason: "等待用户确认 P0 汇报" },
          reports: [
            { id: "rep-A", kind: "p0", ackState: "gate-blocked", requiresAck: true, ackDeadline: W65_FUTURE },
            { id: "rep-B", kind: "p0", ackState: "unacked", requiresAck: false, ackDeadline: W65_FUTURE2 },
            { id: "rep-C", kind: "p0", ackState: "acked" },
            { id: "rep-D", kind: "p0", ackState: "superseded" },
          ],
        } },
        { summary: { id: "c-duty", status: "blocked", units: "1/1", objective: "仅 duty 的汇报", pendingApprovals: 0, openQuestions: 0, updatedAt: new Date(W65_NOW).toISOString() }, detail: { blocked: { code: "REPORT_GATE", reason: "等待确认" }, reports: [] } },
        { summary: { id: "c-q", status: "running", units: "1/2", objective: "读取" + secretPath, pendingApprovals: 0, openQuestions: 1, updatedAt: new Date(W65_NOW).toISOString() }, detail: {} },
      ],
      duty: { items: [
        { campaignId: "c-duty", kind: "p0.unacked", state: "escalated", payload: { reportId: "rep-D1", ackDeadline: W65_FUTURE } },
      ] },
      ledger: [
        { seq: 21, at: new Date(W65_NOW - 1000).toISOString(), kind: "approval.granted", campaignId: "c-q", payload: { actor: { kind: "human" }, risk: "r2", scope: "secret-scope-value" } },
        { seq: 20, at: new Date(W65_NOW - 2000).toISOString(), kind: "question.answered", campaignId: "c-q", payload: { by: "human", effect: "revise", answer: "secret-answer-value" } },
      ],
    });
    const attentionDetails = { "c-q": {
      id: "c-q", status: "running", objective: "读取" + secretPath, approvals: [], reports: [],
      questions: [{ id: "q-san", kind: "choice", text: "读取" + secretPath + " 的正文不该上屏", reversible: true, state: "open", expiresAt: W65_FUTURE2, actionable: true,
        options: [{ id: "approve", label: "读取" + secretPath + " 后同意" }, { id: "revise", label: "任务 " + rawToken + " 修改" }] }],
    } };
    const h = await w65Mount({ state, attentionDetails });
    const root = h.root;
    const desk = w65Desk(root);
    let ackCards = root.querySelectorAll('.ac-desk-card[data-desk-bucket="ack"]');
    assert.equal(ackCards.length, 3, "rep-A、rep-B、rep-D1；acked/superseded 不入卡");
    const ackModel = h.hook.dock.deskLastModel.pending.ack;
    const keyForReport = (rid) => {
      const item = ackModel.find((x) => x.reportId === rid);
      assert.ok(item, "待确认模型应含 " + rid);
      return item.key;
    };
    const keyA = keyForReport("rep-A");
    const keyB = keyForReport("rep-B");
    const keyD = keyForReport("rep-D1");
    const cardByKey = (k) => root.querySelector('.ac-desk-card[data-desk-key="' + k + '"]');
    const cardA = cardByKey(keyA);
    const cardB = cardByKey(keyB);
    const cardD = cardByKey(keyD);
    assert.ok(cardA && cardB && cardD, "三张汇报确认卡均可按模型 key 定位");
    for (const c of ackCards) {
      assert.equal(c.querySelector("pre"), null, "汇报确认卡不再渲染复制模板");
      assert.equal(c.querySelector(".ac-desk-hint"), null);
      assert.equal(c.querySelectorAll('[data-action="copy-reply"]').length, 0);
      assert.deepEqual(c.querySelector(".ac-desk-actions").querySelectorAll("button").map((b) => b.textContent), ["面板确认已读", "看任务"]);
      assert.equal(c.textContent.includes("cluster_report_ack"), false);
    }
    assert.equal(cardA.getAttribute("data-desk-key").includes("c-multi"), false, "data 属性只放不透明 key");
    assert.ok(cardA.textContent.includes("确认后引擎将清除该汇报闸门并续跑"));
    assert.equal(cardB.textContent.includes("确认后引擎将清除该汇报闸门并续跑"), false, "同单非闸门报告不得承诺解封");
    assert.ok(cardD.textContent.includes("已升级"));
    assert.ok(cardD.textContent.includes("确认只记回执，不会自动解封任务"));
    assert.equal(cardD.textContent.includes("确认后引擎将清除该汇报闸门并续跑"), false);
    for (const c of [cardA, cardB]) {
      assert.equal(c.querySelector(".ac-desk-card-title").textContent, "后汇报", "fallback 标题经 deskSafeTitle 净化");
    }
    assert.equal(cardD.querySelector(".ac-desk-card-title").textContent, "仅 duty 的汇报");
    // 问题卡：只走面板回答；无复制草稿/模板
    const qCard = root.querySelector('.ac-desk-card[data-desk-bucket="decide"][data-desk-kind="question"]');
    assert.ok(qCard);
    assert.equal(qCard.querySelector(".ac-desk-card-title").textContent, "未命名任务");
    assert.equal(qCard.querySelector("pre"), null);
    assert.equal(qCard.querySelector(".ac-desk-hint"), null);
    assert.equal(qCard.querySelectorAll('[data-action="copy-reply"]').length, 0);
    assert.deepEqual(qCard.querySelectorAll("button").map((b) => b.textContent), ["去面板回答"]);
    assert.equal(qCard.textContent.includes("后同意") || qCard.textContent.includes("修改"), false, "选项草稿不再上屏");
    assert.equal(qCard.textContent.includes("cluster_answer"), false);
    assert.equal(Number(h.hook.dock.deskLastModel.counts.actionable), 4);
    // 时间线标题净化、无正文；整张案头（含 pre）不出现敏感路径/会话内容，data-*/aria/title 不出现原始 campaignId
    const recentTitles = root.querySelector(".ac-desk-recent").querySelectorAll(".ac-desk-recent-title").map((el) => el.textContent);
    assert.deepEqual(recentTitles, ["未命名任务", "未命名任务"], "recent 标题同样经 deskSafeTitle 净化（两条均属 c-q；新→旧，不残留路径/原始 id）");
    const visible = w65VisibleText(desk);
    const allText = desk.textContent || "";
    for (const secret of [secretPath, "/Users/alice", "company-secret", "roadmap.txt", rawToken, "secret-scope-value", "secret-answer-value", "的正文不该上屏"]) {
      assert.equal(allText.includes(secret), false, "案头文本（含 pre）不得出现 " + secret);
      assert.equal(visible.includes(secret), false, "可见文本不得出现 " + secret);
    }
    const stack = [desk].concat(desk.querySelectorAll("*"));
    for (const el of stack) {
      assert.equal(el.getAttribute("data-desk-key") == null || /^[A-Za-z0-9_-]+$/.test(el.getAttribute("data-desk-key")), true);
      for (const name of el.attrs || []) {
        const val = el.getAttribute(name);
        for (const rawId of ["c-multi", "c-duty", "c-q", rawToken, "rep-A", "rep-B", "rep-D1"]) {
          assert.equal(String(val).includes(rawId), false, "属性 " + name + " 不得含原始 id/reportId：" + val);
        }
        assert.equal(String(val).includes("alice"), false, "属性 " + name + " 不得含路径：" + val);
      }
      if (el.tagName === "PRE") {
        assert.equal(el.getAttribute("data-desk-key") == null, true);
        assert.equal(el.getAttribute("title") == null, true);
        assert.equal(el.getAttribute("aria-label") == null, true);
      }
    }
    // 确认 rep-A：成功请求一次；本地把该报告标 acked 并经 quiet 重拉，卡消失，同单 rep-B 仍在
    w65Click(cardA.querySelector('[data-action="ack-report"]'));
    await w65Settle();
    const posts = w65PostPaths(h.calls, /\/api\/reports\/ack$/);
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0].body, { campaignId: "c-multi", reportId: "rep-A" });
    assert.equal(w65PostPaths(h.calls, /\/api\/control/).length, 0, "确认后不自动 retry/解封");
    ackCards = root.querySelectorAll('.ac-desk-card[data-desk-bucket="ack"]');
    assert.equal(ackCards.length, 2, "只移除 rep-A，不得误删同单 rep-B 或 duty-only rep-D1");
    assert.equal(cardByKey(keyA), null, "rep-A 卡已移除");
    assert.ok(cardByKey(keyB), "同单 rep-B 仍在");
    assert.ok(cardByKey(keyD), "duty-only rep-D1 仍在");
    assert.equal(Number(h.hook.dock.deskLastModel.counts.actionable), 3);
    // 再确认 duty-only rep-D1：同样移除，duty 的本地 ack 生效且不重试整单；剩 rep-B
    const cardD2 = cardByKey(keyD);
    w65Click(cardD2.querySelector('[data-action="ack-report"]'));
    await w65Settle();
    assert.equal(w65PostPaths(h.calls, /\/api\/reports\/ack$/).length, 2);
    assert.equal(w65PostPaths(h.calls, /\/api\/control/).length, 0);
    ackCards = root.querySelectorAll('.ac-desk-card[data-desk-bucket="ack"]');
    assert.equal(ackCards.length, 1);
    assert.equal(cardByKey(keyB), ackCards[0], "剩余的是 rep-B 卡");
    assert.equal(w65Notice(root).includes("已复制"), false);
    h.dispose();
  });
});

// ---------- W68 受管 lead 团队只读展示 ----------
describe("W68 受管 lead 团队：节点卡/行/管理层级徽标与检查器团队明细", () => {
  const W68_LEAD_FULL = "session-lead-0123456789abcdef";
  const W68_MEMBER_FULL = "session-member-0123456789abcdef";
  const W68_REJECT_FULL = "session-rejected-0123456789abcdef";

  function w68RichLeadNode() {
    return {
      id: "u-team", kind: "unit", title: "受管领队节点", status: "running", phaseId: "execute", deps: [], attempts: 1,
      sessionId: W68_LEAD_FULL, teamRole: "lead", teamSize: 3,
      team: {
        id: "team-u-team", leadSessionId: W68_LEAD_FULL, campaignId: "c-detail", nodeId: "u-team", unitId: "u-team",
        teamSize: 3, status: "open", memberCount: 2,
        members: [
          {
            subagentId: W68_MEMBER_FULL, label: "<img src=x onerror=alert(1)>", order: 1, activity: "running", governance: "managed",
            surface: { ok: true }, tokens: { input: 1200, output: 34, cached: 5 }, actualModel: { provider: "deepseek", model: "v4" },
          },
          {
            subagentId: "session-member-two-0123456789", label: "", order: 2, activity: "inactive", governance: "managed",
            surface: { ok: false, error: "restrict_failed" }, tokens: { input: 5, output: 0, cached: 0 },
          },
        ],
        violations: [{
          code: "member_surface_failed", subagentId: "session-member-two-0123456789", at: "2026-12-17T16:00:00.000Z",
          message: `成员 ${"session-member-two-0123456789"} 交互面同步裁剪失败：restrict_failed`,
        }],
        rejected: [{
          subagentId: W68_REJECT_FULL, parentSessionId: W68_LEAD_FULL, reason: "team_size_exceeded",
          message: `团队超限，拒绝 ${W68_REJECT_FULL}`,
        }],
        tokens: { input: 1300, output: 50, cached: 5 },
        leadTokens: { input: 100, output: 16, cached: 0 },
        memberTokens: { input: 1200, output: 34, cached: 5 },
        capacityWeight: 4,
      },
      tokens: { input: 1300, output: 50, cached: 5 },
    };
  }

  async function w68MountNodes(nodes, inspectId, tab) {
    const fetchStub = detailFetch();
    const mounted = mountPanel({ source: instrumentPanelSource(source), panelModel, fetch: fetchStub });
    const hook = mounted.win.__acTest;
    hook.openDetail("c-detail");
    await flushMicrotasks();
    assert.equal(hook.dock.detailError, null, "loadDetail 失败：" + String(hook.dock.detailError));
    hook.dock.nodes = hook.normalizeNodes(nodes);
    hook.dock.inspectNode = inspectId || null;
    hook.dock.detailTab = tab || "nodes";
    hook.dock.advanced = true; // hierarchy 属于技术细节页签；保持 W63 默认折叠行为不变
    hook.render();
    return Object.assign({ hook }, mounted);
  }

  function w68NodeRow(root, id) {
    return root.querySelectorAll(".ac-row").find((row) => {
      const mono = row.querySelector(".ac-mono");
      return mono && mono.textContent === id;
    });
  }

  test("(a) 带 team 的 lead 节点：行/拓扑卡徽标、成员 label 仅文本化（无 IMG/SCRIPT）、surface/tokens/违规/拒绝摘要齐全", async () => {
    const { root, dispose, hook } = await w68MountNodes([
      w68RichLeadNode(),
      { id: "u-plain", kind: "unit", title: "普通节点", status: "pending", phaseId: "execute", deps: [] },
    ], null, "nodes");
    try {
      const row = w68NodeRow(root, "u-team");
      assert.ok(row, "应渲染领队节点行");
      const chip = row.querySelector('[data-field="node-team-badge"]');
      assert.ok(chip, "lead 节点行应有团队徽标");
      assert.equal(chip.textContent, "领队 · 成员 2/3");
      assert.match(chip.className, /ac-tone-mute/);
      assert.match(chip.className, /ac-node-team-badge/);
      const warn = row.querySelector('[data-field="node-team-violations"]');
      assert.ok(warn, "有违规时应有治理违规徽标");
      assert.equal(warn.textContent, "治理违规 1");
      assert.match(warn.className, /ac-tone-warn/);
      const plainRow = w68NodeRow(root, "u-plain");
      assert.ok(plainRow);
      assert.equal(plainRow.querySelector('[data-field="node-team-badge"]'), null);
      assert.equal(root.querySelector('[data-key="node-team"]'), null, "未选中节点时不应展开团队块");

      // 拓扑卡（lanes）同样带徽标，普通节点不带。
      hook.dock.detailTab = "lanes";
      hook.dock.inspectNode = null;
      hook.render();
      const card = root.querySelector('.ac-node[data-nid="u-team"]');
      assert.ok(card, "应渲染领队节点卡");
      assert.equal(card.querySelector('[data-field="node-team-badge"]').textContent, "领队 · 成员 2/3");
      assert.equal(card.querySelector('[data-field="node-team-violations"]').textContent, "治理违规 1");
      const plainCard = root.querySelector('.ac-node[data-nid="u-plain"]');
      assert.ok(plainCard, "应渲染普通节点卡");
      assert.equal(plainCard.querySelector('[data-field="node-team-badge"]'), null);
      assert.equal(plainCard.querySelector('[data-field="node-team-violations"]'), null);

      // 节点列表点击/选中后展开检查器团队块。
      hook.dock.detailTab = "nodes";
      hook.dock.inspectNode = "u-team";
      hook.render();
      const box = root.querySelector('[data-key="node-team"]');
      assert.ok(box, "选中 lead 节点后应展开团队块");
      assert.equal(box.getAttribute("data-field"), "node-team");
      assert.equal(box.open, true);
      const text = box.textContent;
      assert.match(text, /受管团队/);
      assert.match(text, /状态：进行中/);
      assert.match(text, /团队合计 tokens：in 1,300 \/ out 50/);
      assert.match(text, /lead 自身 tokens：in 100 \/ out 16/);
      assert.match(text, /成员合计 tokens：in 1,200 \/ out 34/);
      const members = box.querySelectorAll(".ac-team-member");
      assert.equal(members.length, 2);
      assert.match(members[0].textContent, /<img src=x onerror=alert\(1\)>/);
      assert.match(members[0].textContent, /运行中/);
      assert.match(members[0].textContent, /工具面已裁剪/);
      assert.match(members[0].textContent, /tokens in 1,200 \/ out 34/);
      assert.match(members[0].textContent, /模型 deepseek\/v4/);
      assert.match(members[1].textContent, /成员 #2/);
      assert.match(members[1].textContent, /已结束/);
      assert.match(members[1].textContent, /裁剪失败/);
      assert.match(members[1].textContent, /裁剪错误：restrict_failed/);
      assert.match(members[1].textContent, /tokens in 5 \/ out 0/);
      const violations = box.querySelector('[data-field="node-team-violations-list"]');
      assert.ok(violations);
      assert.match(violations.textContent, /member_surface_failed：成员 … 交互面同步裁剪失败：restrict_failed/);
      const rejected = box.querySelector('[data-field="node-team-rejected"]');
      assert.ok(rejected);
      assert.match(rejected.textContent, /超限\/拒绝：1 名/);
      assert.match(rejected.textContent, /team_size_exceeded：团队超限，拒绝 …/);
      assert.equal(root.querySelectorAll("img").length, 0, "label 中的 <img> 不得成为真实节点");
      assert.equal(root.querySelectorAll("script").length, 0, "label 中的标签文本不得生成脚本节点");
      for (const secret of [W68_LEAD_FULL, W68_MEMBER_FULL, W68_REJECT_FULL, "session-member-two-0123456789"]) {
        assert.equal(root.textContent.includes(secret), false, "DOM 文本不得包含完整会话 ID：" + secret);
        assert.equal(box.textContent.includes(secret), false, "团队块文本不得包含完整会话 ID：" + secret);
      }
    } finally {
      dispose();
    }
  });

  test("(b) lead 但 team=null：徽标显示上限与尚未观测到成员，不渲染团队块且不抛错；team 存在但 0 成员时块内给空提示", async () => {
    const { root, dispose, hook } = await w68MountNodes([
      { id: "u-lead-null", kind: "unit", title: "仅登记领队", status: "running", phaseId: "execute", teamRole: "lead", teamSize: 4, team: null },
      { id: "u-empty-team", kind: "unit", title: "空团队", status: "running", phaseId: "execute", teamRole: "lead", teamSize: 2, team: { teamSize: 2, status: "open", memberCount: 0, members: [], tokens: { input: 0, output: 0, cached: 0 } } },
    ], "u-lead-null", "nodes");
    try {
      const row = w68NodeRow(root, "u-lead-null");
      assert.ok(row);
      const chip = row.querySelector('[data-field="node-team-badge"]');
      assert.ok(chip);
      assert.equal(chip.textContent, "受管 lead · 团队上限 4 · 尚未观测到成员");
      assert.equal(row.querySelector('[data-field="node-team-violations"]'), null);
      assert.doesNotMatch(row.textContent, /影子|未纳管/);
      assert.equal(root.querySelector('[data-key="node-team"]'), null, "team=null 时不渲染团队块");

      hook.dock.inspectNode = "u-empty-team";
      hook.render();
      const box = root.querySelector('[data-key="node-team"]');
      assert.ok(box, "team 对象存在时应渲染团队块");
      assert.equal(box.getAttribute("data-field"), "node-team");
      assert.match(box.textContent, /受管团队/);
      assert.match(box.textContent, /尚未观测到成员/);
      assert.match(box.textContent, /团队合计 tokens：in 0 \/ out 0/);
      assert.equal(box.querySelectorAll(".ac-team-member").length, 0);
    } finally {
      dispose();
    }
  });

  test("(c) 普通节点与旧数据（team=null 且非 lead）完全不出现 node-team 块或领队徽标", async () => {
    const { root, dispose } = await w68MountNodes([
      { id: "u-plain", kind: "unit", title: "普通节点", status: "running", phaseId: "execute", deps: [], sessionId: "sess-plain-123", teamRole: null, teamSize: null, team: null },
    ], "u-plain", "nodes");
    try {
      const row = w68NodeRow(root, "u-plain");
      assert.ok(row);
      assert.equal(row.querySelector('[data-field="node-team-badge"]'), null);
      assert.equal(row.querySelector('[data-field="node-team-violations"]'), null);
      assert.equal(root.querySelector('[data-key="node-team"]'), null);
      const inspector = root.querySelector(".ac-inspector");
      assert.ok(inspector);
      assert.doesNotMatch(inspector.textContent, /受管团队|领队 · 成员/);
      assert.equal(inspectorValue(root, "会话"), "sess-plain-123", "普通节点会话行保持原样");
    } finally {
      dispose();
    }
  });

  test("(d) 不泄露完整会话 ID：检查器会话行只显示尾号，DOM 文本无完整 lead/member/rejected ID，复制按钮仍保留", async () => {
    const { root, dispose } = await w68MountNodes([w68RichLeadNode()], "u-team", "nodes");
    try {
      assert.equal(inspectorValue(root, "会话"), "…" + W68_LEAD_FULL.slice(-8));
      const box = root.querySelector('[data-key="node-team"]');
      assert.ok(box);
      for (const secret of [W68_LEAD_FULL, W68_MEMBER_FULL, W68_REJECT_FULL, "session-member-two-0123456789"]) {
        assert.equal(root.textContent.includes(secret), false, "DOM 文本不得包含完整会话 ID：" + secret);
      }
      const copyBtn = root.querySelectorAll("button").find((b) => b.textContent.includes("复制会话 ID"));
      assert.ok(copyBtn, "检查器仍保留复制会话 ID 的调试入口");
    } finally {
      dispose();
    }
  });

  test("(e) 管理层级同样展示团队徽标；member.surface=null 显示中性无回执，不误报裁剪失败", async () => {
    const node = {
      id: "u-hier", kind: "unit", title: "层级领队", status: "running", phaseId: "execute", deps: [],
      teamRole: "lead", teamSize: 2,
      team: {
        teamSize: 2, status: "closed", resultStatus: "completed", closeReason: "completed", memberCount: 1,
        members: [{ order: 1, label: "无回执成员", activity: "running", surface: null, tokens: { input: 7, output: 8, cached: 0 } }],
        tokens: { input: 7, output: 8, cached: 0 },
        leadTokens: { input: 0, output: 0 }, memberTokens: { input: 7, output: 8 },
      },
      tokens: { input: 7, output: 8, cached: 0 },
    };
    const { root, dispose, hook } = await w68MountNodes([node], null, "hierarchy");
    try {
      const hierRow = root.querySelector('.ac-hier-node[data-node="u-hier"]');
      assert.ok(hierRow, "应渲染管理层级节点行");
      assert.equal(hierRow.querySelector('[data-field="node-team-badge"]').textContent, "领队 · 成员 1/2");
      hook.dock.inspectNode = "u-hier";
      hook.render();
      const box = root.querySelector('[data-key="node-team"]');
      assert.ok(box);
      assert.match(box.textContent, /状态：已关闭/);
      assert.match(box.textContent, /结果：已完成/);
      assert.match(box.textContent, /关闭原因：已完成/);
      const member = box.querySelector(".ac-team-member");
      assert.ok(member);
      assert.match(member.textContent, /无回执成员/);
      assert.match(member.textContent, /无回执/);
      assert.doesNotMatch(member.textContent, /裁剪失败|裁剪错误/);
      const surfaceBadge = member.querySelectorAll(".ac-badge").find((b) => b.textContent === "无回执");
      assert.ok(surfaceBadge);
      assert.match(surfaceBadge.className, /ac-tone-mute/);
      assert.doesNotMatch(surfaceBadge.className, /ac-tone-bad/);
    } finally {
      dispose();
    }
  });
});


// ===========================================================================
// W70-1 / W70-2 / W70-3 / W71：面板补线（真实源码 + 假 DOM/fetch，全部走用户可见 DOM）。
// ===========================================================================
describe("W70/W71 面板补线：当前阻断/验收态、归档/放弃/解除归档、预算状态与人类续额、渐进降级", () => {
  function w70Fetch(options = {}) {
    const calls = [];
    const fetch = (url, init) => {
      const u = String(url);
      const method = (init && init.method) || "GET";
      let body = null;
      if (init && init.body) { try { body = JSON.parse(String(init.body)); } catch (e) { body = String(init.body); } }
      calls.push({ url: u, method, body });
      let payload;
      if (u.includes("/api/state")) {
        const include = u.includes("includeArchived=1");
        payload = options.state ? (typeof options.state === "function" ? options.state(u, include) : options.state) : { ok: true, campaigns: [], archivedCount: 0 };
      } else if (options.route && Object.prototype.hasOwnProperty.call(options.route, u.replace(/^.*?\/api\//, "/api/"))) {
        const key = u.replace(/^.*?\/api\//, "/api/");
        payload = options.route[key];
      } else if (options.post) {
        payload = options.post;
      } else {
        payload = { ok: true };
      }
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(payload)) });
    };
    fetch.calls = calls;
    return fetch;
  }

  function fireClick(el) {
    assert.ok(el, "要点击的元素不存在");
    const arr = el.listeners && el.listeners.get("click");
    assert.ok(arr && arr.length, "元素没有 click 监听器：" + el.textContent);
    arr[0]({ preventDefault() {}, stopPropagation() {} });
  }

  function fireInput(el, value) {
    assert.ok(el, "要输入的元素不存在");
    el.value = String(value);
    const arr = el.listeners && el.listeners.get("input");
    assert.ok(arr && arr.length, "元素没有 input 监听器");
    arr[0]({ target: el });
  }

  function mountW70(options = {}) {
    const fetch = w70Fetch(options);
    const mounted = mountPanel({ source: instrumentPanelSource(source), panelModel, fetch });
    return { ...mounted, hook: mounted.win.__acTest, fetch };
  }

  async function enterTaskDetail(h, rawCampaign) {
    const campaign = h.hook.projectCampaign(rawCampaign);
    assert.ok(campaign, "projectCampaign 应返回任务");
    h.hook.dock.list = Object.assign({}, h.hook.dock.list || {}, { campaigns: [campaign] });
    h.hook.dock.detail = { campaign, constraints: [], approvals: [], events: [], ledger: [], page: null, revisions: null, constraintState: null };
    h.hook.dock.detailLoading = false;
    h.hook.dock.detailError = null;
    h.hook.dock.nodes = [];
    h.hook.dock.selectedId = campaign.id;
    h.hook.dock.inspectNode = null;
    h.hook.dock.view = "detail";
    h.hook.dock.route = { name: "task", tk: campaign.id };
    h.hook.dock.detailTab = "overview";
    h.hook.render();
    return campaign;
  }

  test("W70-1 详情：当前阻断按 category 中文显示并带下一步；历史 block 只作历史，不抢当前", async () => {
    const h = mountW70();
    try {
      const raw = {
        id: "c-blocked", status: "blocked", objective: "修复验收失败", terminal: false,
        blocked: { code: "verification_exhausted", category: "verification_exhausted", reason: "两轮修复均被验收拒绝", nextAction: "等人类裁决是否接受残余", retryable: false, at: "2026-01-02T10:00:00Z" },
        blockedHistory: [
          { code: "waiting_retry", category: "waiting_retry", reason: "等待第 2 次重试", at: "2026-01-01T09:00:00Z", nextAction: "等待重试调度" },
          { code: "awaiting_human", category: "awaiting_human", reason: "等人类确认计划", at: "2026-01-01T08:00:00Z" },
        ],
        acceptance: { verdict: "rejected", fixRounds: { used: 2, max: 2, remaining: 0, exhausted: true, lastOutcome: "rejected" } },
      };
      await enterTaskDetail(h, raw);
      const banner = h.root.querySelector('[data-field="blocked-banner"]');
      assert.ok(banner, "详情应显示阻断区");
      assert.equal(banner.getAttribute("data-blocked-current"), "true");
      const current = banner.querySelector('[data-field="blocked-current"]');
      assert.ok(current, "详情应显示当前阻断");
      assert.match(current.textContent, /修复验收失败|两轮修复均被验收拒绝/);
      assert.match(current.textContent, /验收耗尽/);
      assert.doesNotMatch(current.textContent, /等待第 2 次重试|等人类确认计划/);
      const cat = h.root.querySelector('[data-field="blocked-current-category"]');
      assert.ok(cat);
      assert.match(cat.textContent, /验收耗尽/);
      const next = h.root.querySelector('[data-field="blocked-next-action"]');
      assert.ok(next);
      assert.match(next.textContent, /等人类裁决是否接受残余/);
      const hist = h.root.querySelector('[data-field="blocked-history"]');
      assert.ok(hist, "历史阻断应只读折叠");
      assert.match(hist.textContent, /等待重试/);
      assert.match(hist.textContent, /等人类/);
      assert.match(hist.textContent, /等待第 2 次重试/);
      assert.ok(h.root.querySelector('[data-field="campaign-acceptance-fact"]'), "详情 facts 应显示验收结论");
      assert.match(h.root.querySelector('[data-field="campaign-acceptance-fact"]').textContent, /rejected/);
      assert.match(h.root.querySelector('[data-field="campaign-fix-rounds"]').textContent, /2\/2/);
    } finally { h.dispose(); }
  });

  test("W70-1 节点：行与检查器显示 completed · 验收 rejected；当前错误只认 currentError，历史错误进尝试历史", async () => {
    const h = mountW70();
    try {
      const node = h.hook.projectNode({
        id: "u-node", kind: "unit", status: "completed", title: "实现节点",
        currentError: "当前错误：验收未通过",
        error: "旧错误：第一次尝试超时",
        acceptance: { verdict: "rejected" },
        attempt: { lastError: { message: "上次尝试：连接断开", attemptId: "att-2", at: "2026-01-01T00:00:00Z", reason: "transient" } },
      });
      const row = h.hook.renderNodeRow(node);
      const rowAcc = row.querySelector('[data-field="node-row-acceptance"]');
      assert.ok(rowAcc, "节点行应显示验收态");
      assert.equal(rowAcc.textContent, "completed · 验收 rejected");
      const rowErr = row.querySelector('[data-field="node-row-current-error"]');
      assert.ok(rowErr);
      assert.match(rowErr.textContent, /当前错误：验收未通过/);
      assert.doesNotMatch(row.textContent, /旧错误：第一次尝试超时|上次尝试：连接断开/);

      const insp = h.hook.renderInspector(node);
      const inspAcc = insp.querySelector('[data-field="inspector-node-acceptance"]');
      assert.ok(inspAcc);
      assert.match(inspAcc.textContent, /completed · 验收 rejected/);
      const cur = insp.querySelector('[data-field="inspector-current-error"]');
      assert.ok(cur);
      assert.match(cur.textContent, /当前错误：验收未通过/);
      assert.doesNotMatch(cur.textContent, /旧错误|上次尝试/);
      const hist = insp.querySelector('[data-field="node-attempt-history"]');
      assert.ok(hist, "历史错误应放尝试历史");
      assert.match(hist.textContent, /已归档的旧错误/);
      assert.match(hist.textContent, /旧错误：第一次尝试超时/);
      assert.match(hist.textContent, /上次尝试：连接断开/);

      // 非 failed 节点即使只有旧 error，也不能冒充 currentError。
      const stale = h.hook.projectNode({ id: "u-stale", kind: "unit", status: "completed", title: "旧错误残留", error: "历史遗留错误" });
      assert.equal(h.hook.renderNodeRow(stale).querySelector('[data-field="node-row-current-error"]'), null);
      const staleHist = h.hook.renderInspector(stale).querySelector('[data-field="node-attempt-history"]');
      assert.ok(staleHist);
      assert.match(staleHist.textContent, /历史遗留错误/);
    } finally { h.dispose(); }
  });

  test("W70-2 详情：归档按钮确认后 POST /api/campaign/archive；放弃并归档必须二次确认且文案明确不可撤销/保留证据；解除归档 POST /api/campaign/unarchive", async () => {
    const postCalls = (h) => h.fetch.calls.filter((c) => c.method === "POST");
    const h = mountW70({ post: { ok: true } });
    try {
      await enterTaskDetail(h, { id: "c-arch", status: "running", objective: "归档测试", terminal: false });
      const archiveBtn = h.root.querySelector('[data-field="campaign-archive-btn"]');
      const abandonBtn = h.root.querySelector('[data-field="campaign-abandon-btn"]');
      assert.ok(archiveBtn, "活跃任务详情应有归档按钮");
      assert.ok(abandonBtn, "活跃非终态任务详情应有放弃并归档按钮");
      assert.equal(archiveBtn.textContent, "归档");
      assert.equal(abandonBtn.textContent, "放弃并归档");

      fireClick(archiveBtn);
      let confirm = h.root.querySelector('[data-field="campaign-archive-confirm"]');
      assert.ok(confirm, "点击归档应出现确认弹窗");
      assert.equal(confirm.getAttribute("data-kind"), "archive");
      assert.equal(confirm.getAttribute("data-step"), "1");
      assert.match(confirm.querySelector('[data-field="campaign-archive-confirm-text"]').textContent, /解除归档/);
      assert.equal(postCalls(h).length, 0, "确认前不得发送 POST");
      fireClick(confirm.querySelector('[data-field="campaign-archive-cancel-btn"]'));
      assert.equal(h.root.querySelector('[data-field="campaign-archive-confirm"]'), null, "取消应关闭确认弹窗");
      assert.equal(postCalls(h).length, 0);

      fireClick(h.root.querySelector('[data-field="campaign-archive-btn"]'));
      confirm = h.root.querySelector('[data-field="campaign-archive-confirm"]');
      const reasonInput = confirm.querySelector('[data-field="campaign-archive-reason"]');
      fireInput(reasonInput, "已完成交付归档");
      fireClick(confirm.querySelector('[data-field="campaign-archive-confirm-btn"]'));
      await flushMicrotasks();
      let posts = postCalls(h);
      assert.equal(posts.length, 1);
      assert.match(posts[0].url, /\/api\/campaign\/archive$/);
      assert.deepEqual(posts[0].body, { campaignId: "c-arch", reason: "已完成交付归档" });
    } finally { h.dispose(); }

    const h2 = mountW70({ post: { ok: true } });
    try {
      await enterTaskDetail(h2, { id: "c-abandon", status: "running", objective: "放弃测试", terminal: false });
      fireClick(h2.root.querySelector('[data-field="campaign-abandon-btn"]'));
      let confirm = h2.root.querySelector('[data-field="campaign-archive-confirm"]');
      assert.ok(confirm);
      assert.equal(confirm.getAttribute("data-kind"), "abandon");
      assert.equal(confirm.getAttribute("data-step"), "1");
      let text = confirm.querySelector('[data-field="campaign-archive-confirm-text"]').textContent;
      assert.match(text, /不可撤销/);
      assert.match(text, /证据/);
      assert.match(text, /保留/);
      assert.match(text, /不再默认显示/);
      assert.equal(postCalls(h2).length, 0, "第一次确认不得直接提交放弃");
      assert.ok(confirm.querySelector('[data-field="campaign-abandon-confirm-btn"]') === null, "step1 不应直接出现最终提交按钮");

      fireClick(confirm.querySelector('[data-field="campaign-abandon-next"]'));
      assert.equal(postCalls(h2).length, 0, "推进到二次确认不得发送请求");
      confirm = h2.root.querySelector('[data-field="campaign-archive-confirm"]');
      assert.equal(confirm.getAttribute("data-step"), "2");
      text = confirm.querySelector('[data-field="campaign-archive-confirm-text"]').textContent;
      assert.match(text, /二次确认/);
      assert.match(text, /不可撤销/);
      assert.match(text, /证据与账本保留/);
      assert.match(text, /不再默认显示/);
      fireInput(confirm.querySelector('[data-field="campaign-archive-reason"]'), "方向调整，放弃");
      fireClick(confirm.querySelector('[data-field="campaign-abandon-confirm-btn"]'));
      await flushMicrotasks();
      const posts = postCalls(h2);
      assert.equal(posts.length, 1);
      assert.match(posts[0].url, /\/api\/campaign\/abandon$/);
      assert.deepEqual(posts[0].body, { campaignId: "c-abandon", reason: "方向调整，放弃", confirmed: true });
    } finally { h2.dispose(); }

    const h3 = mountW70({ post: { ok: true } });
    try {
      await enterTaskDetail(h3, { id: "c-old", status: "cancelled", objective: "旧任务", archived: true, archivedAt: "2026-01-03T00:00:00Z", terminal: true });
      assert.equal(h3.root.querySelector('[data-field="campaign-archive-btn"]'), null, "已归档任务不再显示归档按钮");
      assert.equal(h3.root.querySelector('[data-field="campaign-abandon-btn"]'), null, "已归档任务不再显示放弃按钮");
      const unarchiveBtn = h3.root.querySelector('[data-field="campaign-unarchive-btn"]');
      assert.ok(unarchiveBtn, "已归档任务详情应有解除归档按钮");
      assert.equal(unarchiveBtn.textContent, "解除归档");
      fireClick(unarchiveBtn);
      const confirm = h3.root.querySelector('[data-field="campaign-archive-confirm"]');
      assert.ok(confirm);
      assert.equal(confirm.getAttribute("data-kind"), "unarchive");
      assert.match(confirm.textContent, /不会恢复运行/);
      fireClick(confirm.querySelector('[data-field="campaign-unarchive-confirm-btn"]'));
      await flushMicrotasks();
      const posts = postCalls(h3);
      assert.equal(posts.length, 1);
      assert.match(posts[0].url, /\/api\/campaign\/unarchive$/);
      assert.deepEqual(posts[0].body, { campaignId: "c-old" });
    } finally { h3.dispose(); }

    // 非验证人类（agent/只读投影）：不显示任何归档入口，避免越权尝试。
    const h4 = mountW70();
    try {
      await enterTaskDetail(h4, { id: "c-agent", status: "running", objective: "agent 视角", terminal: false });
      h4.hook.dock.list.humanVerified = false;
      h4.hook.render();
      assert.equal(h4.root.querySelector('[data-field="campaign-archive-btn"]'), null);
      assert.equal(h4.root.querySelector('[data-field="campaign-abandon-btn"]'), null);
      assert.equal(h4.root.querySelector('[data-field="campaign-unarchive-btn"]'), null);
      assert.equal(h4.root.querySelector('[data-field="budget-adjust-open"]'), null);
    } finally { h4.dispose(); }
  });


  test("W87/W70-3 预算面板：区分实时累计毛耗与硬墙时点快照、软超预算继续中；80% 警告；人类可选提交绝对新上限到同源 POST", async () => {
    const exceededBudget = {
      enabled: true, status: "exceeded_blocked", source: "default", formulaVersion: "v1", budgetN: 3,
      limits: { maxTotalTokens: 1000, maxWallMs: 3600000 },
      tokenBudget: { soft: true, enabled: true, limit: 1000, spentTokens: 1800, basis: "gross_tokens_incl_cache_read", formula: "uncachedInput+cacheRead+cacheWrite+output", reliable: false, exceeded: true, exceededAt: "2026-01-02T09:00:00Z", overrunTokens: 800 },
      spent: { tokens: 1800, knownTokens: 1800, unknownReceipts: 2, activeWallMs: 3600000, activeMs: 3600000 },
      coverage: { reliable: false, status: "partial", unknownReceipts: 2, missingExpectations: 0, pendingExpectations: 1 },
      trippedAt: "2026-01-02T10:00:00Z", trippedReason: "wall", triggerDims: ["wall"],
      hardTrip: {
        at: "2026-01-02T10:00:00Z", reason: "wall", dims: ["wall"],
        spentAtTrip: { tokens: 1500, unknownReceipts: 2, activeWallMs: 3600000 },
        limitsAtTrip: { maxTotalTokens: 1000, maxWallMs: 3600000 }, inFlightAtTrip: 1,
        overrunAtTrip: { tokens: 0, wallMs: 2000 },
      },
      softExceeded: {
        at: "2026-01-02T09:00:00Z", reason: "usage", limit: 1000,
        spentAtTrip: { tokens: 1100, unknownReceipts: 1, activeWallMs: 2000000 },
        overrunTokens: 100, revision: 0, liveSpentTokens: 1800, liveOverrunTokens: 800, legacy: false,
      },
      overrunAtTrip: { tokens: 0, wallMs: 2000 }, hardLimitEnforced: { tokens: false, wall: true },
      adjustRevision: 1, suggestions: { tokens: [{ label: "+50%", maxTotalTokens: 1500 }], wall: [{ label: "+24h", maxWallMs: 7200000 }] },
    };
    const newBudget = { enabled: true, status: "ok", limits: { maxTotalTokens: 5000, maxWallMs: 3600000 }, spent: { tokens: 980, knownTokens: 980, unknownReceipts: 2, activeWallMs: 1200000 }, coverage: { reliable: false, status: "partial", unknownReceipts: 2 }, adjustRevision: 2 };
    const h = mountW70({ post: { ok: true, budget: newBudget } });
    try {
      await enterTaskDetail(h, { id: "c-budget", status: "running", objective: "预算触顶任务", terminal: false, budget: exceededBudget });
      const section = h.root.querySelector('[data-field="budget-section"]');
      assert.ok(section, "详情应显示预算区");
      assert.equal(section.getAttribute("data-budget-status"), "exceeded_blocked");
      assert.match(section.querySelector('[data-field="detail-budget-status"]').textContent, /硬墙触顶/);
      assert.match(section.querySelector('[data-field="budget-limits"]').textContent, /1,?000|1000/);
      assert.match(section.querySelector('[data-field="budget-limits"]').textContent, /墙钟|小时|分钟|3600000/);
      const spentText = section.querySelector('[data-field="budget-spent"]').textContent;
      assert.match(spentText, /实时累计毛耗/);
      assert.match(spentText, /cacheRead/);
      assert.match(spentText, /1,800|1800/);
      assert.match(spentText, /unknown 2 笔/);
      const exceeded = section.querySelector('[data-field="budget-exceeded"]');
      assert.ok(exceeded, "触顶必须显示 budget_exceeded 提示");
      assert.match(exceeded.textContent, /budget_exceeded/);
      assert.match(exceeded.textContent, /触顶时点快照/);
      assert.match(exceeded.textContent, /1,?500/);
      assert.match(exceeded.textContent, /非当前累计/);
      assert.match(exceeded.textContent, /硬上限/);
      assert.match(exceeded.textContent, /墙钟/);
      const softEl = section.querySelector('[data-field="budget-soft-exceeded"]');
      assert.ok(softEl, "软超限应单独展示且不阻断");
      assert.match(softEl.textContent, /软超预算/);
      assert.match(softEl.textContent, /继续中/);
      assert.match(softEl.textContent, /1,?100/);
      assert.match(softEl.textContent, /1,800|1800/);
      assert.match(softEl.textContent, /boundary\.maxTokens/);
      assert.doesNotMatch(softEl.textContent, /cluster_budget/);
      assert.match(section.querySelector('[data-field="budget-basis"]').textContent, /实时累计毛耗/);
      assert.match(section.querySelector('[data-field="budget-basis"]').textContent, /cacheRead/);
      assert.ok(section.querySelector('[data-field="budget-unknown"]'), "unknown 回执应如实提示");
      assert.match(section.querySelector('[data-field="budget-coverage"]').textContent, /不可靠|partial/);
      assert.ok(section.querySelector('[data-field="budget-suggestions"]'));

      const openBtn = section.querySelector('[data-field="budget-adjust-open"]');
      assert.ok(openBtn, "验证人类应看到调整预算按钮");
      assert.equal(openBtn.textContent, "调整预算（人类可选）");
      fireClick(openBtn);
      let form = h.root.querySelector('[data-field="budget-form"]');
      assert.ok(form, "点击应展开调整预算表单");
      const tokensInput = form.querySelector('[data-field="budget-max-tokens"]');
      const wallInput = form.querySelector('[data-field="budget-max-wall"]');
      const reasonInput = form.querySelector('[data-field="budget-reason"]');
      assert.equal(tokensInput.value, "1000", "表单应预填当前绝对上限");
      assert.equal(wallInput.value, "3600000");
      // 缺理由：前端校验不发请求（后端仍会兜底）。
      fireClick(form.querySelector('[data-field="budget-adjust-submit"]'));
      await flushMicrotasks();
      assert.equal(h.fetch.calls.filter((c) => c.method === "POST").length, 0, "理由为空不得提交");
      assert.match(h.root.querySelector('[data-field="budget-form-error"]').textContent, /理由/);

      form = h.root.querySelector('[data-field="budget-form"]');
      fireInput(form.querySelector('[data-field="budget-max-tokens"]'), "5000");
      fireInput(form.querySelector('[data-field="budget-reason"]'), "用户批准续额，继续收口");
      fireClick(form.querySelector('[data-field="budget-adjust-submit"]'));
      await flushMicrotasks();
      const posts = h.fetch.calls.filter((c) => c.method === "POST");
      assert.equal(posts.length, 1);
      assert.match(posts[0].url, /\/api\/campaign\/budget\/adjust$/);
      assert.deepEqual(posts[0].body, { campaignId: "c-budget", reason: "用户批准续额，继续收口", maxTotalTokens: 5000, maxWallMs: 3600000 });
      const result = h.root.querySelector('[data-field="budget-form-result"]');
      assert.ok(result, "成功后应显示服务端返回的新预算状态");
      assert.match(result.textContent, /预算已调整/);
      assert.match(result.textContent, /5,?000|5000/);
      assert.match(h.root.querySelector('[data-field="budget-notice"]').textContent, /预算已调整/);
    } finally { h.dispose(); }

    // 80% 警告单独验证。
    const h2 = mountW70();
    try {
      await enterTaskDetail(h2, {
        id: "c-warn", status: "running", objective: "预算告警任务", terminal: false,
        budget: { enabled: true, status: "warning", limits: { maxTotalTokens: 10000, maxWallMs: 600000 }, spent: { tokens: 8200, knownTokens: 8200, activeWallMs: 500000 }, warnings: { tokens: { reached: true }, wall: { reached: true } }, coverage: { reliable: true, status: "complete" } },
      });
      const section = h2.root.querySelector('[data-field="budget-section"]');
      assert.ok(section);
      assert.match(section.querySelector('[data-field="detail-budget-status"]').textContent, /80%/);
      const warn = section.querySelector('[data-field="budget-warning"]');
      assert.ok(warn);
      assert.match(warn.textContent, /80% 警告/);
      assert.match(warn.textContent, /tokens 80% 警告/);
      assert.match(warn.textContent, /墙钟 80% 警告/);
      assert.equal(section.querySelector('[data-field="budget-exceeded"]'), null, "未触顶不应显示触顶提示");
    } finally { h2.dispose(); }

    // 旧服务端 / 未启用预算：整块省略，不报错。
    const h3 = mountW70();
    try {
      await enterTaskDetail(h3, { id: "c-nobudget", status: "running", objective: "旧服务无预算", terminal: false });
      assert.equal(h3.root.querySelector('[data-field="budget-section"]'), null, "无预算字段应优雅降级隐藏");
      assert.ok(h3.root.querySelector('[data-field="campaign-archive-btn"]'), "其他详情功能不受影响");
      const h4 = mountW70();
      try {
        await enterTaskDetail(h4, { id: "c-disabled", status: "running", objective: "预算未启用", terminal: false, budget: { enabled: false, status: "not_enabled" } });
        assert.equal(h4.root.querySelector('[data-field="budget-section"]'), null, "not_enabled 预算整块省略");
        assert.equal(h4.root.querySelector('[data-field="budget-adjust-open"]'), null);
      } finally { h4.dispose(); }
    } finally { h3.dispose(); }
  });

  test("W70-3 非人类/归档/终态：不显示续额表单入口", async () => {
    const budget = { enabled: true, status: "ok", limits: { maxTotalTokens: 1000, maxWallMs: 3600000 }, spent: { tokens: 100, knownTokens: 100, activeWallMs: 1000 } };
    const h = mountW70();
    try {
      await enterTaskDetail(h, { id: "c-ro", status: "running", objective: "只读", terminal: false, budget });
      h.hook.dock.list.humanVerified = false;
      h.hook.render();
      assert.equal(h.root.querySelector('[data-field="budget-adjust-open"]'), null, "非验证人类不显示调整预算按钮");
      assert.ok(h.root.querySelector('[data-field="budget-section"]'), "预算状态仍可只读查看");

      h.hook.dock.list.humanVerified = true;
      h.hook.render();
      assert.ok(h.root.querySelector('[data-field="budget-adjust-open"]'), "验证人类应恢复入口");

      await enterTaskDetail(h, { id: "c-term", status: "completed", objective: "终态", terminal: true, budget });
      assert.equal(h.root.querySelector('[data-field="budget-adjust-open"]'), null, "终态任务预算只读");
      assert.ok(h.root.querySelector('[data-field="budget-section"]'));

      await enterTaskDetail(h, { id: "c-arc", status: "cancelled", objective: "归档", terminal: true, archived: true, budget });
      assert.equal(h.root.querySelector('[data-field="budget-adjust-open"]'), null, "已归档任务不显示续额入口");
    } finally { h.dispose(); }
  });

  test("W87 面板预算：soft_exceeded 标软超预算·继续中且不显示停批；legacy_blocked 诚实提示未自动恢复且需人类处理", async () => {
    const h = mountW70();
    try {
      await enterTaskDetail(h, {
        id: "c-soft", status: "running", objective: "软超预算继续中", terminal: false,
        budget: {
          enabled: true, status: "soft_exceeded", source: "explicit", adjustRevision: 2,
          limits: { maxTotalTokens: 1000, maxWallMs: 3600000 },
          tokenBudget: { soft: true, enabled: true, limit: 1000, spentTokens: 1800, basis: "gross_tokens_incl_cache_read", reliable: true, exceeded: true, overrunTokens: 800 },
          spent: { tokens: 1800, knownTokens: 1800, unknownReceipts: 0, activeWallMs: 250000, buckets: { uncachedInput: 1200, cacheRead: 400, cacheWrite: 100, output: 100 } },
          coverage: { reliable: true, status: "complete" },
          softExceeded: {
            at: "2026-01-02T09:00:00Z", reason: "usage", limit: 1000,
            spentAtTrip: { tokens: 1100, unknownReceipts: 0, activeWallMs: 200000 },
            overrunTokens: 100, revision: 1, liveSpentTokens: 1800, liveOverrunTokens: 800, legacy: false,
          },
          hardLimitEnforced: { tokens: false, wall: true }, warning80: false, warnings: {},
        },
      });
      const section = h.root.querySelector('[data-field="budget-section"]');
      assert.ok(section);
      assert.equal(section.getAttribute("data-budget-status"), "soft_exceeded");
      assert.match(section.querySelector('[data-field="detail-budget-status"]').textContent, /软超预算·继续中|软超预算 · 继续中/);
      const soft = section.querySelector('[data-field="budget-soft-exceeded"]');
      assert.ok(soft);
      assert.match(soft.textContent, /继续中/);
      assert.match(soft.textContent, /不阻断/);
      assert.match(soft.textContent, /1,?100/);
      assert.match(soft.textContent, /1,800|1800/);
      assert.match(soft.textContent, /boundary\.maxTokens/);
      assert.doesNotMatch(soft.textContent, /cluster_budget/);
      assert.equal(section.querySelector('[data-field="budget-exceeded"]'), null, "token 软超限不得显示为预算触顶/停批");
      assert.match(section.querySelector('[data-field="budget-spent"]').textContent, /实时累计毛耗/);
      assert.match(section.querySelector('[data-field="budget-basis"]').textContent, /含 cacheRead/);

      await enterTaskDetail(h, {
        id: "c-legacy-blocked", status: "blocked", objective: "历史预算阻断", terminal: false,
        budget: {
          enabled: true, status: "legacy_blocked", limits: { maxTotalTokens: 1000, maxWallMs: 3600000 },
          spent: { tokens: 1200, knownTokens: 1200, unknownReceipts: 0, activeWallMs: 1000 },
          coverage: { reliable: true, status: "complete" }, tokenBudget: { soft: true, enabled: true, limit: 1000, spentTokens: 1200, overrunTokens: 200, exceeded: true },
          hardLimitEnforced: { tokens: false, wall: true }, softExceeded: null,
        },
      });
      const blockedSection = h.root.querySelector('[data-field="budget-section"]');
      assert.equal(blockedSection.getAttribute("data-budget-status"), "legacy_blocked");
      assert.match(blockedSection.querySelector('[data-field="detail-budget-status"]').textContent, /历史预算阻断/);
      const legacy = blockedSection.querySelector('[data-field="budget-legacy-blocked"]');
      assert.ok(legacy);
      assert.match(legacy.textContent, /未自动恢复/);
      assert.match(legacy.textContent, /公开工具不提供预算恢复/);
      assert.match(legacy.textContent, /需人类复核/);
      assert.doesNotMatch(legacy.textContent, /cluster_budget|action=resume/);
      assert.equal(blockedSection.querySelector('[data-field="budget-exceeded"]'), null, "历史 token-only blocked 不得误报为硬墙触顶");
    } finally { h.dispose(); }
  });

  test("W71：campaign preset / 有效 canary / maxFixRounds 来源按已投影字段展示；缺字段整行省略", async () => {
    const h = mountW70();
    try {
      await enterTaskDetail(h, {
        id: "c-plan", status: "running", objective: "计划投影", terminal: false,
        plan: {
          preset: { id: "fast-fix", version: 2, applied: true },
          canary: { requested: true, effective: false, reason: "single_unit" },
          maxFixRounds: 2, maxFixRoundsSource: "preset:fast-fix@2",
        },
      });
      const facts = h.root.querySelector(".ac-facts");
      assert.ok(facts);
      const text = facts.textContent;
      assert.match(text, /预设/);
      assert.match(text, /fast-fix/);
      assert.match(text, /有效 canary|canary/);
      assert.match(text, /单单元不适用/);
      assert.match(text, /maxFixRounds/);
      assert.match(text, /预设 fast-fix@2/);

      // 无 plan 字段：不显示任何计划行，也不报错。
      await enterTaskDetail(h, { id: "c-noplan", status: "running", objective: "无计划投影", terminal: false });
      const facts2 = h.root.querySelector(".ac-facts");
      assert.doesNotMatch(facts2.textContent, /预设|有效 canary|maxFixRounds/);
    } finally { h.dispose(); }
  });

  test("W70-1/W71：验收徽标旁显示非独立验收与不可交付原因码，lead-self 误带 passed 也不显示通过", async () => {
    const h = mountW70();
    try {
      await enterTaskDetail(h, {
        id: "c-lead-self", status: "running", objective: "显式自验", terminal: false,
        acceptance: { verdict: "not_run", independent: false, verificationMode: "lead-self", units: { accepted: 1, total: 1 } },
        deliveryGate: { ok: true, code: "lead_self", error: null, independent: false, mode: "lead-self" },
      });
      const fact = h.root.querySelector('[data-field="campaign-acceptance-fact"]');
      assert.ok(fact, "详情 facts 应有验收徽标组");
      assert.match(fact.textContent, /验收：not_run/);
      assert.match(fact.textContent, /独立验收：否/);
      assert.match(fact.textContent, /非独立验收/);
      assert.doesNotMatch(fact.textContent, /验收：passed|验收：通过/);
      assert.equal(fact.getAttribute("data-acceptance-independent"), "false");
      assert.ok(h.root.querySelector('[data-field="campaign-acceptance-fact-independence"]'), "应显示非独立验收徽标");
      const ov = h.root.querySelector('[data-field="overview-acceptance"]');
      assert.ok(ov);
      assert.match(ov.textContent, /非独立验收/);

      // 防御性：异常载荷同时声称 passed + independent=false，仍不得显示通过（fail-closed 到 not_run）
      await enterTaskDetail(h, {
        id: "c-lead-passed", status: "running", objective: "异常载荷", terminal: false,
        acceptance: { verdict: "passed", independent: false, verificationMode: "lead-self" },
        deliveryGate: { ok: true, code: "lead_self", independent: false, mode: "lead-self" },
      });
      const fact2 = h.root.querySelector('[data-field="campaign-acceptance-fact"]');
      assert.ok(fact2);
      assert.doesNotMatch(fact2.textContent, /验收：passed|验收：通过/);
      assert.match(fact2.textContent, /独立验收：否/);
      assert.equal(fact2.getAttribute("data-acceptance-verdict"), "not_run");

      // independent 待验收：显示不可交付 + code + 原因短标签（完整说明在 title）
      await enterTaskDetail(h, {
        id: "c-pending", status: "running", objective: "独立验收 pending", terminal: false,
        acceptance: { verdict: "not_run", independent: true, verificationMode: "independent", units: { accepted: 0, total: 1 }, verifyPending: true },
        deliveryGate: { ok: false, code: "verification_pending", error: "待验收：verify 节点未完成/未通过（verify），不能交付/验收", independent: true, mode: "independent" },
      });
      const fact3 = h.root.querySelector('[data-field="campaign-acceptance-fact"]');
      assert.ok(fact3);
      assert.match(fact3.textContent, /不可交付/);
      assert.match(fact3.textContent, /verification_pending/);
      assert.match(fact3.textContent, /待验收/);
      const gate = h.root.querySelector('[data-field="campaign-acceptance-fact-delivery-gate"]');
      assert.ok(gate, "应显示不可交付徽标");
      assert.equal(gate.getAttribute("data-delivery-gate-code"), "verification_pending");
      assert.match(gate.title || "", /不能交付/);
      assert.equal(h.root.querySelector('[data-field="campaign-acceptance-fact-independence"]'), null, "独立验收不应显示非独立徽标");
      const ovGate = h.root.querySelector('[data-field="overview-acceptance-delivery-gate"]');
      assert.ok(ovGate, "概览验收徽标旁也应显示不可交付");
      assert.match(ovGate.textContent, /不可交付/);

      // 旧快照（无 acceptance/deliveryGate）不显示徽标也不报错
      await enterTaskDetail(h, { id: "c-old", status: "running", objective: "旧快照", terminal: false });
      assert.equal(h.root.querySelector('[data-field="campaign-acceptance-fact"]'), null);
      assert.equal(h.root.querySelector('[data-field="campaign-acceptance-fact-delivery-gate"]'), null);
    } finally { h.dispose(); }
  });

  test("W70-1/W71：live 从 /api/state 行补齐 deliveryGate/plan，真实 plan 投影驱动 Canary 与 maxFixRounds 行", async () => {
    const row = {
      id: "c-live-plan", status: "running", objective: "live 投影", units: "1/2", terminal: false,
      acceptance: { verdict: "not_run", independent: true, verificationMode: "independent", units: { accepted: 1, total: 2 } },
      deliveryGate: { ok: false, code: "verification_pending", error: "待验收：verify 节点未完成/未通过（verify），不能交付/验收", independent: true, mode: "independent" },
      canary: { state: "skipped", reasons: [] },
      plan: {
        preset: { id: "batch", version: 1 }, defaultsVersion: "2026-12-18.1",
        canary: { requested: true, effective: true, reason: "multi_unit" },
        maxFixRounds: 1, maxFixRoundsSource: "preset:batch@1", verify: true,
      },
    };
    const h = mountW70({ state: { ok: true, campaigns: [row] } });
    try {
      await flushMicrotasks();
      // 详情帧缺派生字段（旧服务）：由同 id 的 /api/state 行补齐；顶层派生 canary 与 plan.canary 不混
      const bare = { id: "c-live-plan", status: "running", objective: "live 投影", units: "1/2" };
      const merged = h.hook.campaignFromPayload({ campaign: bare, detail: {} });
      assert.ok(merged);
      // 面板在 vm 里创建对象，跨 realm 原型不同：按 JSON 结构比较
      assert.deepEqual(JSON.parse(JSON.stringify(merged.plan)), row.plan);
      assert.deepEqual(JSON.parse(JSON.stringify(merged.deliveryGate)), row.deliveryGate);
      assert.deepEqual(JSON.parse(JSON.stringify(merged.acceptance)), row.acceptance);
      assert.deepEqual(JSON.parse(JSON.stringify(merged.canary)), row.canary);

      await enterTaskDetail(h, merged);
      const facts = h.root.querySelector(".ac-facts");
      assert.ok(facts);
      assert.ok(facts.querySelector('[data-field="campaign-preset"]'));
      assert.match(facts.querySelector('[data-field="campaign-preset"]').textContent, /batch@1/);
      assert.match(facts.querySelector('[data-field="campaign-defaults-version"]').textContent, /2026-12-18\.1/);
      const canaryRow = facts.querySelector('[data-field="campaign-canary"]');
      assert.ok(canaryRow, "真实 plan 投影下不应丢失 Canary 行");
      assert.match(canaryRow.textContent, /有效 canary：开启/);
      assert.match(canaryRow.textContent, /多单元启用/);
      const fixRow = facts.querySelector('[data-field="campaign-max-fix-rounds"]');
      assert.ok(fixRow);
      assert.match(fixRow.textContent, /maxFixRounds=1/);
      assert.match(fixRow.textContent, /预设 batch@1/);
      const gateChip = h.root.querySelector('[data-field="campaign-acceptance-fact-delivery-gate"]');
      assert.ok(gateChip);
      assert.equal(gateChip.getAttribute("data-delivery-gate-code"), "verification_pending");

      // 只有旧 plan（无 canary/defaultsVersion）：不伪造计划默认值，保留旧版来源
      await enterTaskDetail(h, {
        id: "c-old-plan", status: "running", objective: "旧 plan", terminal: false,
        plan: { maxFixRounds: 0, maxFixRoundsSource: "legacy" },
        acceptance: { verdict: "not_run", independent: true, verificationMode: "independent" },
        canary: { state: "skipped", reasons: [] },
      });
      const facts2 = h.root.querySelector(".ac-facts");
      assert.equal(facts2.querySelector('[data-field="campaign-canary"]'), null, "旧 plan 无 canary 字段：不显示 Canary 行");
      const fix2 = facts2.querySelector('[data-field="campaign-max-fix-rounds"]');
      assert.ok(fix2);
      assert.match(fix2.textContent, /maxFixRounds=0/);
      assert.match(fix2.textContent, /旧版默认/);
    } finally { h.dispose(); }
  });

  test("W71：资源→诊断读取 /api/state.runtime 的版本/defaultsVersion/capabilities/SKILL 状态；字段缺失不报错不显示", async () => {
    const runtime = {
      version: "0.70.3", defaultsVersion: "defaults-v2", skillVersion: "skill-v3",
      capabilities: { topologies: ["single", "mapReduce"], presets: ["fast-fix", "quality"], clusterRunFields: ["preset", "maxFixRounds"], policyFields: ["canary", "maxFixRounds"], deprecatedPolicyFields: ["oldField"], planSchemaVersion: 2, skillVersion: "skill-v3" },
      skill: { status: "stale", installedVersion: "skill-v1", currentVersion: "skill-v3" },
    };
    const h = mountW70({ state: { ok: true, campaigns: [], runtime } });
    try {
      await flushMicrotasks();
      h.win.location.hash = "#/resources/diagnostics";
      await flushMicrotasks();
      h.hook.render();
      const fold = h.root.querySelector('[data-field="diag-runtime"]');
      assert.ok(fold, "资源诊断应有运行时折叠块");
      assert.equal(h.root.querySelector('[data-field="runtime-info"]'), null, "折叠块默认收起，打开才渲染主体");
      fold.open = true;
      const toggleHandler = fold.listeners && fold.listeners.get("toggle") && fold.listeners.get("toggle")[0];
      assert.ok(toggleHandler, "折叠块应可展开");
      toggleHandler({});
      const panel = h.root.querySelector('[data-field="runtime-info"]');
      assert.ok(panel, "展开后应显示运行时信息");
      assert.match(panel.querySelector('[data-field="runtime-version"]').textContent, /0\.70\.3/);
      assert.match(panel.querySelector('[data-field="runtime-defaults-version"]').textContent, /defaults-v2/);
      assert.match(panel.querySelector('[data-field="runtime-skill-status"]').textContent, /过期|旧|stale/);
      assert.match(panel.querySelector('[data-field="runtime-skill-installed-version"]').textContent, /skill-v1/);
      assert.match(panel.querySelector('[data-field="runtime-skill-version"]').textContent, /skill-v3/);
      assert.match(panel.querySelector('[data-field="runtime-caps-topologies"]').textContent, /mapReduce/);
      assert.match(panel.querySelector('[data-field="runtime-caps-presets"]').textContent, /fast-fix/);
      assert.match(panel.querySelector('[data-field="runtime-skill-warning"]').textContent, /SKILL|技能/);
    } finally { h.dispose(); }

    const h2 = mountW70({ state: { ok: true, campaigns: [] } });
    try {
      await flushMicrotasks();
      h2.win.location.hash = "#/resources/diagnostics";
      await flushMicrotasks();
      h2.hook.render();
      const fold2 = h2.root.querySelector('[data-field="diag-runtime"]');
      assert.ok(fold2);
      fold2.open = true;
      fold2.listeners.get("toggle")[0]({});
      assert.equal(h2.root.querySelector('[data-field="runtime-info"]'), null, "旧服务无 runtime 字段：不显示不猜");
    } finally { h2.dispose(); }

    const h3 = mountW70({
      state: {
        ok: true,
        campaigns: [],
        runtime: {
          version: "0.70.3",
          skills: {
            "agent-cluster": { status: "current", installedVersion: 44 },
            "prompt-craft": { status: "stale", installedVersion: null },
          },
        },
      },
    });
    try {
      await flushMicrotasks();
      h3.win.location.hash = "#/resources/diagnostics";
      await flushMicrotasks();
      h3.hook.render();
      const fold3 = h3.root.querySelector('[data-field="diag-runtime"]');
      assert.ok(fold3);
      fold3.open = true;
      fold3.listeners.get("toggle")[0]({});
      const panel3 = h3.root.querySelector('[data-field="runtime-info"]');
      assert.match(panel3.querySelector('[data-field="runtime-skill-status"]').textContent, /current|一致/);
      const promptCraftStatus = panel3.querySelector('[data-field="runtime-skill-prompt-craft-status"]');
      assert.ok(promptCraftStatus, "应显示 prompt-craft skill 状态");
      assert.match(promptCraftStatus.textContent, /stale|过期|旧/);
      assert.match(panel3.querySelector('[data-field="runtime-skill-prompt-craft-installed-version"]').textContent, /未安装|未识别/);
      assert.match(panel3.querySelector('[data-field="runtime-skill-warning"]').textContent, /prompt-craft/);
    } finally { h3.dispose(); }
  });
});

// ===========================================================================
// W72：原生子代理自动纳管（只读投影 + 同源操作；真实面板源码 + 假 DOM/fetch）。
// ===========================================================================
describe("W72 原生子代理（自动纳管）：组织卡 / 项目负责人详情 / 发消息 / 停止当前轮次", () => {
  const W72_SID = "sess-native-project-owner-a";
  const W72_NODES = [
    { id: "native-lead", parentId: W72_SID, depth: 1, path: "lead", name: "lead", label: "调研负责人", mode: "spawn", activity: "running", executing: true, live: true },
    { id: "native-worker", parentId: "native-lead", depth: 2, path: "lead/worker", name: "worker", label: "整理资料", mode: "fork", activity: "running", executing: false, live: true },
    { id: "native-ghost", parentId: W72_SID, depth: 1, path: "ghost", label: "已结束但暂未刷新", mode: "spawn", activity: "running", executing: false, live: false },
  ];

  function w72Ok(payload, status = 200) {
    return { ok: status >= 200 && status < 300, status, text: () => Promise.resolve(JSON.stringify(payload)) };
  }

  function w72State(nativeSubagents) {
    return {
      ok: true, scope: "all", total: 0, campaigns: [],
      projectOwners: {
        workspaces: [{
          workspaceId: "ws-native",
          primary: {
            projectOwnerId: "project-owner-native", sessionId: W72_SID, name: "原生项目负责人", state: "active",
            objective: "", occupancy: { state: "idle" }, nativeSubagents,
          },
          tempCandidates: [], ended: [],
        }],
      },
    };
  }

  function w72Fetch(options = {}) {
    const calls = [];
    const fetch = (url, init) => {
      const u = String(url);
      const method = (init && init.method) || "GET";
      let body = null;
      if (init && init.body) { try { body = JSON.parse(String(init.body)); } catch (e) { body = String(init.body); } }
      calls.push({ url: u, method, body });
      if (u.includes("/api/state")) {
        const payload = typeof options.state === "function" ? options.state(u) : options.state;
        return Promise.resolve(w72Ok(payload || { ok: true, campaigns: [] }));
      }
      if (u.includes("/api/native-subagent/") && typeof options.native === "function") return options.native({ url: u, method, body, calls });
      return Promise.resolve(w72Ok({ ok: true, accepted: true }));
    };
    fetch.calls = calls;
    return fetch;
  }

  async function w72Mount(nativeSubagents, options = {}) {
    const fetch = w72Fetch({
      state: w72State(nativeSubagents),
      native: options.native,
    });
    const mounted = mountPanel({
      source: instrumentPanelSource(source),
      panelModel,
      fetch,
      initialHash: options.initialHash || "#/org",
    });
    mounted.hook = mounted.win.__acTest;
    await flushMicrotasks();
    mounted.hook.render();
    await flushMicrotasks();
    return { ...mounted, fetch };
  }

  function clickIn(el) {
    assert.ok(el, "要点击的元素不存在");
    const arr = el.listeners && el.listeners.get("click");
    assert.ok(arr && arr.length, "元素没有 click 监听器：" + el.textContent);
    arr[0]({ preventDefault() {}, stopPropagation() {} });
  }

  function inputIn(el, value) {
    assert.ok(el, "要输入的元素不存在");
    el.value = String(value);
    const arr = el.listeners && el.listeners.get("input");
    assert.ok(arr && arr.length, "元素没有 input 监听器");
    arr[0]({ target: el });
  }

  function rowOf(root, id) {
    return root.querySelectorAll('[data-field="org-native-node"]').find((el) => el.getAttribute("data-target-id") === id) || null;
  }






});

// ===========================================================================
// W74：价值观页（静态内容，始终可达；与 values.md 同口径）
// ===========================================================================
describe("0045 S1 项目工作台 IA：无旧抬头/三页签/底部入口、项目首屏与旧路由归并（真实源码挂载）", () => {
  function seededState() {
    const projection = buildWorkProjection({
      campaigns: [{
        id: "c-wb", status: "running", objective: "交付试点样本", workspaceId: "ws-wb",
        taskEntry: { config: "single", mode: "auto", boundary: { writeScope: ["work/samples"], maxTokens: 5000, maxWallMs: 3000, workerLimit: 0 } },
        reports: [{ id: "cr-wb", kind: "progress", text: "首批样本已回读", at: "2026-12-22T05:25:00.000Z" }],
        updatedAt: "2026-12-22T05:00:00.000Z",
      }],
      projects: [{
        workspaceId: "ws-wb", name: "试点项目甲", goal: "让试点业务达标", doneWhen: "样本 20 份且独立复核",
        northStar: { key: "confirmed", label: "样本验证数", value: 17, unit: "个", asOf: "2026-12-22T05:40:00.000Z", evidence: "work/northstar.md" },
        funnel: {
          title: "验证漏斗", asOf: "2026-12-22T05:40:00.000Z",
          stages: [
            { key: "candidate", label: "候选", value: 12 },
            { key: "probe_request", label: "probe_request", value: 7, evidence: "work/probe.md" },
            { key: "probe_outcome", label: "probe_outcome", value: 3 },
            { key: "confirmed", label: "confirmed", value: 0 },
          ],
        },
        finalResult: { goalReached: false, summary: "阶段目标尚未达成", evidence: ["work/final.md"], residualRisks: ["样本量仍小"] },
      }],
      projectOwners: { workspaces: [{ workspaceId: "ws-wb", primary: { sessionId: "s-po", name: "负责人甲", state: "active", objective: "让试点业务达标" } }] },
      workspaces: [{ id: "ws-wb", title: "试点项目甲", path: "/proj/wb" }],
      now: "2026-12-22T06:00:00.000Z",
    });
    return {
      ok: true,
      campaigns: [{ summary: { id: "c-wb", status: "running", objective: "交付试点样本", workspaceId: "ws-wb", label: "c-wb", updatedAt: "2026-12-22T05:00:00.000Z" } }],
      workbench: projection, workCards: projection.workCards, tasks: projection.tasks, projects: projection.projects,
      workspaces: [{ id: "ws-wb", title: "试点项目甲", path: "/proj/wb" }],
      projectOwners: { version: 1, workspaces: [{ workspaceId: "ws-wb", primary: { sessionId: "s-po", name: "负责人甲", state: "active", objective: "让试点业务达标" } }] },
      attention: { actionable: 0 }, duty: null, ledger: [], manuals: [],
    };
  }

  function click(el) {
    assert.ok(el, "要点击的元素不存在");
    const handlers = el.listeners && el.listeners.get ? el.listeners.get("click") : null;
    assert.ok(handlers && handlers.length, "元素没有 click 监听器");
    return handlers[0]({ preventDefault() {}, stopPropagation() {} });
  }

  function mountSeeded(hash) {
    return mountPanel({
      source: instrumentPanelSource(source), panelModel, fetch: stateFetch(seededState()), initialHash: hash,
    });
  }

  test("默认/旧 #/org 落项目工作台：旧抬头/三页签/底部两入口全撤，真实种子渲染项目首屏，归并说明跨重绘保留", async () => {
    const h = mountSeeded("#/org");
    try {
      await flushMicrotasks();
      assert.equal(h.win.location.hash, "#/projects");
      assert.equal(h.win.__acTest.dock.view, "projects");
      assert.equal(h.root.querySelector(".ac-head"), null, "旧 head 不再渲染");
      assert.equal(h.root.querySelector(".ac-page-bar"), null, "旧抬头条不再渲染");
      assert.equal(h.root.querySelectorAll('.ac-tab[data-zone]').length, 0, "项目工作台不再渲染 项目/待决策/资源 一级页签");
      assert.equal(h.root.querySelector(".ac-tabbar"), null, "项目工作台无旧一级页签容器");
      assert.equal(h.root.textContent.includes("项目负责人组织"), false, "旧项目负责人组织抬头/副标题不再可见");
      assert.equal(h.root.textContent.includes("只管理项目负责人"), false);
      const valuesEntry = h.root.querySelector('[data-field="workbench-values-link"]');
      assert.ok(valuesEntry, "页头必须有显眼的价值观入口");
      assert.equal(valuesEntry.tagName, "BUTTON", "入口为原生按钮，键盘可用");
      assert.equal(valuesEntry.textContent, "价值观");
      assert.match(valuesEntry.className, /ac-btn-primary/);
      assert.equal(valuesEntry.getAttribute("title"), "查看六条价值观、编辑与自检");
      assert.equal(valuesEntry.getAttribute("data-focus-key"), "workbench-values-link");
      const resourcesEntry = h.root.querySelector('[data-field="workbench-resources-link"]');
      assert.ok(resourcesEntry, "页头必须有可见的资源入口（模型强度、手册、并行度、实例与诊断）");
      assert.equal(resourcesEntry.tagName, "BUTTON", "资源入口为原生按钮，键盘可用");
      assert.equal(resourcesEntry.textContent, "资源");
      assert.match(resourcesEntry.className, /ac-btn-sm/);
      assert.doesNotMatch(resourcesEntry.className, /ac-btn-primary/, "价值观保持主按钮");
      assert.equal(resourcesEntry.getAttribute("data-focus-key"), "workbench-resources-link");
      assert.match(resourcesEntry.getAttribute("title"), /模型强度/);
      assert.match(resourcesEntry.getAttribute("title"), /角色手册/);
      assert.match(resourcesEntry.getAttribute("title"), /并行度/);
      assert.match(resourcesEntry.getAttribute("title"), /实例信息/);
      assert.match(resourcesEntry.getAttribute("title"), /诊断/);
      assert.match(resourcesEntry.getAttribute("aria-label"), /资源：模型强度/);
      const headActions = h.root.querySelector(".ac-wb-head-actions");
      assert.deepEqual(headActions.querySelectorAll("button").map((el) => el.textContent), ["资源", "价值观", "刷新"], "页头顺序：资源、价值观、刷新");
      assert.equal(h.root.textContent.includes("运行信息与诊断"), false, "底部技术诊断入口已删除");
      assert.equal(h.root.querySelector('a[href="#/values"]'), null, "价值观入口用原生按钮，不恢复旧锚点");
      for (const href of ["#/decisions", "#/resources"]) {
        assert.equal(h.root.querySelector('a[href="' + href + '"]'), null, "项目工作台不得再露旧页入口：" + href);
      }
      const notice = h.root.querySelector('[data-field="route-notice"]');
      assert.ok(notice, "旧组织 hash 归并必须给人可读说明");
      assert.match(notice.textContent, /旧组织首页已并入项目总览/);

      const wb = h.root.querySelector('[data-field="workbench"]');
      assert.ok(wb, "默认页必须是项目工作台");
      const projectCard = h.root.querySelector('[data-field="workbench-project"]');
      assert.ok(projectCard, "真实 workbench 种子应渲染项目卡片");
      assert.match(projectCard.textContent, /试点项目甲/);
      assert.match(projectCard.textContent, /样本验证数/);
      assert.equal(h.root.querySelector('[data-field="funnel"]'), null, "卡片首屏不内嵌完整漏斗");
      assert.equal(h.root.querySelector('[data-field="workbench-details"]'), null, "卡片首屏不挂完整细节");
      click(projectCard);
      const project = h.root.querySelector('[data-field="workbench-detail"]');
      assert.ok(project, "点击卡片进入单项目详情");
      assert.match(project.textContent, /试点项目甲/);
      assert.match(project.textContent, /阶段目标尚未达成/);
      const funnel = h.root.querySelector('[data-field="funnel"]');
      assert.ok(funnel, "单项目详情的漏斗应直挂");
      assert.deepEqual(funnel.querySelectorAll(".ac-wb-funnel-value").map((el) => el.textContent), ["12", "7", "3", "0"], "零值必须保留");
      const details = h.root.querySelector('[data-field="workbench-details"]');
      assert.ok(details, "工作/团队/报告/证据应默认收起");
      assert.equal(details.hasAttribute("open"), false, "默认不展开细节");

      for (const oldField of ["org-board", "org-unassigned", "project-owner-detail-page", "project-owner-tech-body"]) {
        assert.equal(h.root.querySelector('[data-field="' + oldField + '"]'), null, "旧组织 UI 不得复活：" + oldField);
      }
      assert.equal(h.root.querySelector('[data-field="standing-rule"]'), null, "顶部常驻红线横幅已撤");

      // 归并提示不能在下一次状态刷新/重绘时被静默清空。
      h.win.__acTest.render();
      assert.ok(h.root.querySelector('[data-field="route-notice"]'), "同一路由内重绘仍保留说明");
      assert.equal(h.win.__acTest.dock.view, "projects");
    } finally {
      h.dispose();
    }
  });

  test("项目工作台重绘与展开详情：始终无旧标题/三页签/价值观与诊断链接，项目首屏数据仍在", async () => {
    const h = mountSeeded("#/projects");
    try {
      await flushMicrotasks();
      assert.equal(h.root.querySelector('[data-field="route-notice"]'), null);
      assert.ok(h.root.querySelector('[data-field="workbench"]'));
      const card = h.root.querySelector('[data-field="workbench-project"]');
      assert.ok(card, "项目卡片应可进入详情");
      click(card);
      assert.ok(h.root.querySelector('[data-field="workbench-detail"]'), "同页切到单项目详情");
      const details = h.root.querySelector('[data-field="workbench-details"]');
      assert.ok(details);
      assert.equal(details.hasAttribute("open"), false);
      // 主目标 goal/doneWhen 已在首屏 details 外直显（不再藏在折叠区），卡片与详情首屏均可见
      const goalSummary = h.root.querySelector('[data-field="project-goal-summary"]');
      assert.ok(goalSummary && details.parentNode.contains(goalSummary), "项目主目标块在首屏直挂且紧邻折叠区之前");
      assert.match(goalSummary.textContent, /主目标（goal）/);
      assert.equal(details.textContent.includes("主目标（goal）"), false, "details 内不重复堆放首屏已展示的主目标块");
      details.setAttribute("open", "");
      assert.ok(details.hasAttribute("open"), "展开详情后真实内容出现");
      assert.match(details.textContent, /全部工作/);
      const checkClean = (phase) => {
        assert.equal(h.root.querySelector(".ac-head"), null, phase + "：旧 head");
        assert.equal(h.root.querySelector(".ac-page-bar"), null, phase + "：旧抬头");
        assert.equal(h.root.querySelectorAll(".ac-tab[data-zone]").length, 0, phase + "：旧三页签");
        assert.equal(h.root.textContent.includes("项目负责人组织"), false, phase + "：旧标题");
        assert.equal(h.root.textContent.includes("规则与价值观"), false, phase + "：旧价值观入口");
        assert.equal(h.root.textContent.includes("运行信息与诊断"), false, phase + "：旧诊断入口");
        assert.ok(h.root.querySelector('[data-field="workbench-values-link"]'), phase + "：页头价值观入口必须始终可见");
        assert.ok(h.root.querySelector('[data-field="workbench-resources-link"]'), phase + "：页头资源入口必须始终可见");
        assert.equal(h.root.querySelector('a[href="#/values"]'), null, phase + "：价值观入口用原生按钮，不恢复旧锚点");
        for (const href of ["#/decisions", "#/resources"]) {
          assert.equal(h.root.querySelector('a[href="' + href + '"]'), null, phase + "：旧页链接 " + href);
        }
      };
      checkClean("展开详情");
      h.win.__acTest.render();
      await flushMicrotasks();
      assert.ok(h.root.querySelector('[data-field="workbench"]'));
      checkClean("状态重绘");
      assert.ok(h.root.querySelector('[data-field="workbench-detail"]'), "状态重绘后仍在同一项目详情");
      assert.ok(h.root.querySelector('[data-field="funnel"]'));
    } finally {
      h.dispose();
    }
  });

  test("路由口径：旧组织/群/任务深链统一归并项目页；panel-model 旧静态深链仍解释但不经工作台入口露出", () => {
    for (const hash of ["#/org", "#/org/g/expired", "#/task/tk-old"]) {
      const res = panelModel.panelRouteNext({ hash, stateStatus: "ok", view: {}, campaigns: [] });
      assert.equal(res.action, "fallback", hash + " 应归并而非复活旧页");
      assert.equal(res.normalizeTo, "#/projects");
      assert.ok(res.notice, hash + " 必须带归并说明");
    }
    for (const name of ["projects", "decisions", "resources", "values"]) {
      const hash = panelModel.buildPanelHash({ name });
      const res = panelModel.panelRouteNext({ hash, stateStatus: "ok", view: {}, campaigns: [] });
      assert.equal(res.action, "render", name + " 仍是合法路由");
      assert.equal(res.route.name, name);
    }
  });
});

describe("W74 价值观页：六条统一价值观、经营审查与始终可达", () => {
  const manual = readFileSync(new URL("../skill/manuals/values.md", import.meta.url), "utf8");
  const tableRows = manual.split(/\r?\n/).map((line) => {
    const m = /^\|\s*([1-6])\s*\|\s*(.+?)\s*\|\s*(.+?)\s*\|\s*(.+?)\s*\|$/.exec(line);
    return m ? { no: Number(m[1]), name: m[2], core: m[3], counter: m[4] } : null;
  }).filter(Boolean);
  const selfCheckStart = manual.indexOf("## 自检 6 问");
  const selfCheckEnd = manual.indexOf("\n## ", selfCheckStart + 1);
  const selfCheck = manual
    .slice(selfCheckStart, selfCheckEnd)
    .split(/\r?\n/)
    .map((line) => /^\d+\.\s+(.+)$/.exec(line))
    .filter(Boolean)
    .map((m) => m[1].trim());
  const behaviorHints = [
    ["事实", "推断", "未验证", "未知", "completed", "verify:false", "delivered", "被纠正"],
    ["最终用户/交付价值", "关键假设", "决定性杠杆", "同口径", "敢删无依据的流程"],
    ["接令即复", "授权内、可逆缺口", "负责人/ETA", "授权后不失联", "越红线才停"],
    ["不伪造回执/数据", "不代签 R2/R3", "不造假、不洗口径", "越红线才停"],
    ["先查已有资源并复用再新建", "预算/墙钟", "触线自动停批", "临时缓存", "定期审查", "边际收益"],
    ["事实→根因", "第三次升级为机制", "把结论写进机制", "没有复验不算改进"]
  ];

  function emptyState() {
    return {
      ok: true, scope: "all", total: 0, campaigns: [], projectOwners: { workspaces: [] },
      workbench: { version: 1, generatedAt: "2026-12-22T00:00:00.000Z", counts: { total: 0, active: 0, byState: {}, bySource: {}, teams: 0, projects: 0, humanDecisions: 0 }, projects: [], workCards: [] },
      duty: { counts: {}, total: 0, items: [] }, ledger: [], ledgerTotal: 0, ledgerLimit: 500,
      verified: true, manuals: [], archivedSupervisors: {}
    };
  }

  function stateFetch(state) {
    return (url) => {
      const path = new URL(String(url), "http://127.0.0.1:59219").pathname;
      let body = { ok: true };
      if (/\/api\/state$/.test(path)) body = state;
      else if (/\/api\/models$/.test(path)) body = { ok: true, models: [], overrides: { version: 1, models: {} } };
      else if (/\/api\/manuals$/.test(path)) body = { ok: true, manuals: [] };
      else if (/\/api\/attention$/.test(path)) body = { ok: true, campaigns: [] };
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(body)) });
    };
  }

  async function mountValues(options = {}) {
    const booted = bootPanel({
      source: instrumentPanelSource(source),
      panelModel,
      fetch: options.fetch || (() => new Promise(() => {}))
    });
    booted.win.location.hash = options.hash || "#/projects";
    const container = booted.doc.createElement("div");
    const dispose = booted.panel.mountDock(container, { page: true });
    for (let i = 0; i < 3; i += 1) await flushMicrotasks();
    const hook = booted.win.__acTest;
    hook.render();
    await flushMicrotasks();
    return { ...booted, container, root: container.firstChild, hook, dispose };
  }

  function clickHandler(el, ev) {
    assert.ok(el, "要点击的元素不存在");
    const handlers = el.listeners && el.listeners.get ? el.listeners.get("click") : null;
    assert.ok(handlers && handlers.length, "元素没有 click 监听器");
    return handlers[0](ev || { preventDefault() {} });
  }

  test("规范同口径：values.md 六条名称/顺序/一句话/反例与源码静态数据完全一致，自检 6 问同步", () => {
    assert.equal(tableRows.length, 6, "values.md 一页 6 条卡应正好 6 行");
    assert.deepEqual(tableRows.map((r) => r.name), ["实事求是", "第一性原理", "向前一步·当责授权", "诚信守界", "勤俭可持续", "复盘进化"]);
    for (const row of tableRows) {
      assert.ok(source.includes('name: "' + row.name + '", core: "' + row.core + '"'), "名称/一句话需与 values.md 逐字一致：" + row.name);
      assert.ok(source.includes('counter: "' + row.counter + '"'), "反例需与 values.md 逐字一致：" + row.name);
    }
    assert.match(source, /var VALUES_PANEL = \[/);
    const start = source.indexOf("var VALUES_SELF_CHECK = [");
    const end = source.indexOf("];", start);
    assert.ok(start > 0 && end > start);
    const block = source.slice(start, end);
    assert.equal(selfCheck.length, 6, "values.md 自检 6 问应正好 6 条");
    for (const [i, line] of selfCheck.entries()) {
      const prefix = tableRows[i].name + "：";
      assert.ok(line.startsWith(prefix), "自检行应带对应价值观名称前缀：" + line);
      assert.ok(block.includes(JSON.stringify(line.slice(prefix.length))), "自检需与 values.md 逐字一致：" + line);
    }
    // 纯静态渲染：只用 h()/btn()（textContent），不拼 HTML、不访问网络/状态。
    const renderStart = source.indexOf("function renderValuesPage()");
    const renderEnd = source.indexOf("function renderResources()", renderStart);
    assert.ok(renderStart > 0 && renderEnd > renderStart);
    const renderBody = source.slice(renderStart, renderEnd);
    assert.doesNotMatch(renderBody, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
    assert.doesNotMatch(renderBody, /fetch\(|XMLHttpRequest|PM\./);
    assert.match(renderBody, /getElementById\("ac-value-" \+ item\.no\)/);
  });

  test("空 state 直达 #/values：六卡全部在主视图、行为/反例/经营审查/自检齐全，红线在价值观页可编辑", async () => {
    const h = await mountValues({ hash: "#/values" });
    try {
      assert.equal(h.win.location.hash, "#/values", "合法直达不改写 hash");
      assert.equal(h.hook.dock.view, "values");
      const page = h.root.querySelector('[data-field="values-page"]');
      assert.ok(page, "应渲染独立价值观页面");
      assert.equal(h.root.querySelectorAll('[data-field="values-page"]').length, 1);
      assert.equal(h.root.querySelectorAll(".ac-tab[data-zone]").length, 0, "0045：旧 项目/待决策/资源 一级导航已删除");
      assert.equal(h.root.querySelector(".ac-tabbar"), null, "旧一级页签容器已删除");
      assert.equal(h.root.querySelector(".ac-page-bar"), null, "旧项目负责人组织抬头已删除");
      assert.equal(h.root.querySelector('[data-field="workbench"]'), null, "价值观页不混入项目工作台");
      assert.equal(h.root.querySelector('[data-field="chairman-desk"]'), null, "价值观页不混入案头");

      assert.equal(h.root.querySelector('[data-field="standing-rule"]'), null, "旧顶部常驻横幅已撤");
      const editor = page.querySelector('[data-field="standing-rules-editor"]');
      assert.ok(editor, "价值观页内部应有常驻红线编辑卡");
      assert.match(editor.textContent, /对外发 IM 消息红线/);
      assert.match(editor.textContent, /任何 agent 未经用户本人逐次明确同意/);
      assert.match(editor.textContent, /最高优先级/);
      assert.doesNotMatch(editor.textContent, /feishu-human-outreach-consent|（id=|· v\d+/, "红线卡不得暴露内部规则 id/版本");
      assert.equal(editor.getAttribute("data-rule-id"), null, "红线卡不带内部规则 id 属性");
      assert.equal(editor.getAttribute("data-rule-version"), null, "红线卡不带内部版本属性");
      assert.ok(editor.querySelector('[data-field="standing-rules-edit-btn"]'), "内置默认也可进入编辑");
      assert.equal(editor.querySelector('[data-field="standing-rules-reset-btn"]').disabled, true, "内置默认时恢复默认禁用");

      const hero = h.root.querySelector('[data-field="values-hero"]');
      assert.ok(hero);
      assert.equal(hero.querySelector("h1").textContent, "价值观");
      assert.match(hero.textContent, /六条统一版/);
      const back = hero.querySelector('[data-field="values-back-workbench"]');
      assert.ok(back, "价值观页必须提供返回项目工作台的真实路径");
      assert.equal(back.tagName, "BUTTON", "返回按钮键盘可用");
      assert.equal(back.textContent, "← 返回项目总览");
      assert.equal(back.getAttribute("data-focus-key"), "values-back-workbench");
      const toolbarNote = h.root.querySelector(".ac-values-toolbar-note");
      assert.ok(toolbarNote, "价值观页应有边界说明");
      assert.equal(toolbarNote.textContent, "保存后只影响之后新组装的各角色价值观上下文（在岗项目负责人、常驻 Leader、成员与节点按角色精选核心句生效）；已发出的提示词、历史证据与账本不改写。");
      const jumps = hero.querySelectorAll("[data-value-jump]");
      assert.equal(jumps.length, 6, "速览六条均可点击跳转");
      assert.deepEqual(jumps.map((b) => b.textContent), tableRows.map((r) => String(r.no).padStart(2, "0") + " " + r.name));

      const grid = page.querySelector('[data-field="values-grid"]');
      assert.ok(grid);
      const cards = grid.querySelectorAll('[data-field="value-card"]');
      assert.equal(cards.length, 6, "主视图一次展示六条，不折叠");
      assert.deepEqual(cards.map((c) => c.querySelector(".ac-value-name").textContent), tableRows.map((r) => r.name), "顺序/名称与规范一致");
      assert.deepEqual(cards.map((c) => c.getAttribute("data-value-no")), ["1", "2", "3", "4", "5", "6"]);
      assert.deepEqual(cards.map((c) => c.querySelector(".ac-value-core").textContent), tableRows.map((r) => r.core));
      assert.deepEqual(cards.map((c) => c.querySelector(".ac-value-counter-text").textContent), tableRows.map((r) => r.counter));
      cards.forEach((card, i) => {
        const behaviors = card.querySelectorAll(".ac-value-behavior");
        assert.ok(behaviors.length >= 3 && behaviors.length <= 4, "每条应列 3–4 条可观察行为");
        const text = card.textContent;
        for (const hint of behaviorHints[i]) assert.ok(text.includes(hint), "卡片缺少关键内容：" + tableRows[i].name + " / " + hint);
        assert.match(card.querySelector(".ac-value-counter-label").textContent, /^反例$/);
      });
      assert.ok(cards[4].textContent.includes("定期审查") && cards[4].textContent.includes("边际收益"), "勤俭可持续卡需包含定期经营审查与边际收益行为");
      assert.ok(cards[5].textContent.includes("没有复验不算改进"), "复盘进化卡需包含改进并复验行为");

      const review = page.querySelector('[data-field="values-operating-review"]');
      assert.ok(review, "主视图需含经营审查区块");
      assert.match(review.textContent, /经营审查 · 大规模同构长跑怎么用/);
      for (const phrase of [
        "每 30 分钟", "每收完一批", "预算/墙钟过半", "连续无进度", "触线自动停批",
        "每个可验收结果的真实成本", "真实 token", "墙钟", "人工注意力", "失败返工", "排队消耗", "剩余分母", "ETA",
        "session / subagent / 团队构型", "重复探测", "skill / 工作流 / 模板 / 构型", "复验"
      ]) assert.ok(review.textContent.includes(phrase), "经营审查区块缺少：" + phrase);
      assert.deepEqual(review.querySelectorAll(".ac-values-review-subtitle").map((el) => el.textContent), ["① 经济性", "② 单任务工作方式", "③ 改进闭环"]);

      const check = page.querySelector('[data-field="values-selfcheck"]');
      assert.ok(check, "次级自检区存在");
      assert.equal(check.tagName, "DETAILS");
      assert.equal(check.getAttribute("open"), null, "自检默认折叠，但不影响六条主视图可见");
      assert.deepEqual(check.querySelectorAll(".ac-values-check-item").map((el) => el.textContent), selfCheck, "自检 6 问与手册同序同文");

      // 静态文本渲染，无脚本/外链/图片注入。
      for (const tag of ["script", "img", "iframe"]) assert.equal(page.querySelectorAll(tag).length, 0, "价值观页不应出现 " + tag);
      assert.equal(page.querySelectorAll("a").length, 0, "卡片/区块不引入外部链接");
    } finally {
      h.dispose();
    }
  });

  test("项目工作台 pending fetch 下页头价值观入口仍可见，旧页签、旧抬头与旧底部链接不复活", async () => {
    const h = await mountValues({ hash: "#/projects" });
    try {
      assert.ok(h.root.querySelector('[data-field="workbench"]'), "加载态仍挂项目工作台");
      const entry = h.root.querySelector('[data-field="workbench-values-link"]');
      assert.ok(entry, "加载态也必须能进入价值观页");
      assert.ok(h.root.querySelector('[data-field="workbench-resources-link"]'), "加载态也必须能进入资源页");
      assert.equal(entry.tagName, "BUTTON");
      assert.equal(entry.textContent, "价值观");
      assert.equal(h.root.querySelectorAll(".ac-tab[data-zone]").length, 0, "旧一级导航不得复活");
      assert.equal(h.root.querySelector(".ac-head"), null, "旧 head 不得复活");
      assert.equal(h.root.querySelector(".ac-page-bar"), null, "旧抬头条不得复活");
      assert.equal(h.root.querySelector('a[href="#/values"]'), null, "不恢复旧价值观锚点");
      for (const href of ["#/decisions", "#/resources"]) {
        assert.equal(h.root.querySelector('a[href="' + href + '"]'), null, "旧页链接不得复活：" + href);
      }
      assert.equal(h.root.textContent.includes("运行信息与诊断"), false, "旧诊断入口不得复活");
    } finally {
      h.dispose();
    }
  });

  test("空盘项目工作台：旧 #/org 归并项目页与空态保留，页头价值观入口可见，旧抬头/三页签/旧锚点/红线横幅不复活", async () => {
    const h = await mountValues({ hash: "#/org", fetch: stateFetch(emptyState()) });
    try {
      assert.equal(h.win.location.hash, "#/projects", "旧组织页入口归并到项目工作台");
      assert.equal(h.hook.dock.view, "projects");
      assert.match(h.root.textContent, /旧组织首页已并入项目总览/, "旧 hash 要给出归并说明，不能静默丢失");
      assert.ok(h.root.querySelector('[data-field="workbench"]'), "应渲染项目工作台");
      assert.match(h.root.textContent, /暂无项目/, "空盘应给出项目空态");
      assert.equal(h.root.querySelector('[data-field="standing-rule"]'), null, "其它页不挂顶部红线横幅");
      assert.equal(h.root.querySelector('[data-field="standing-rules-editor"]'), null, "未进价值观页不渲染编辑器");
      assert.equal(h.root.querySelectorAll(".ac-tab[data-zone]").length, 0, "空盘也不得恢复旧三页签");
      assert.equal(h.root.querySelector(".ac-head"), null, "旧 head 不得复活");
      assert.equal(h.root.querySelector(".ac-page-bar"), null, "旧项目负责人组织抬头不得复活");
      const entry = h.root.querySelector('[data-field="workbench-values-link"]');
      assert.ok(entry, "空盘项目页也保留价值观入口");
      assert.ok(h.root.querySelector('[data-field="workbench-resources-link"]'), "空盘项目页也保留资源入口");
      assert.equal(entry.tagName, "BUTTON");
      assert.equal(h.root.querySelector('a[href="#/values"]'), null, "空态不用旧价值观锚点");
      for (const href of ["#/decisions", "#/resources"]) {
        assert.equal(h.root.querySelector('a[href="' + href + '"]'), null, "空态不得露旧页链接：" + href);
      }
      assert.equal(h.root.textContent.includes("运行信息与诊断"), false, "空态不得露诊断入口");
    } finally {
      h.dispose();
    }
  });

  test("页头价值观入口是可达按钮：进入 #/values，价值观页返回项目工作台；窄面板用可换行操作区", async () => {
    assert.match(source, /\.ac-wb-head\{[^}]*flex-wrap:wrap/, "工作台页头在窄面板可换行");
    assert.match(source, /\.ac-wb-head-actions\{[^}]*flex-wrap:wrap/, "价值观/刷新操作区在窄面板可换行");
    assert.match(source, /\.ac-root \.ac-values-back\{align-self:flex-start\}/, "返回按钮不拉伸占满整行");
    const h = await mountValues({ hash: "#/projects", fetch: stateFetch(emptyState()) });
    try {
      const entry = h.root.querySelector('[data-field="workbench-values-link"]');
      assert.ok(entry, "首屏必须有价值观入口");
      assert.equal(entry.tagName, "BUTTON");
      assert.equal(entry.textContent, "价值观");
      clickHandler(entry);
      await flushMicrotasks();
      assert.equal(h.win.location.hash, "#/values");
      assert.equal(h.hook.dock.view, "values");
      assert.ok(h.root.querySelector('[data-field="values-page"]'), "点击入口进入现有价值观页");
      assert.equal(h.root.querySelector('[data-field="workbench"]'), null, "价值观页不与项目工作台叠渲染");
      const back = h.root.querySelector('[data-field="values-back-workbench"]');
      assert.ok(back, "价值观页必须能回到项目工作台");
      assert.equal(back.tagName, "BUTTON");
      clickHandler(back);
      await flushMicrotasks();
      assert.equal(h.win.location.hash, "#/projects");
      assert.equal(h.hook.dock.view, "projects");
      assert.ok(h.root.querySelector('[data-field="workbench"]'), "返回后到真实项目工作台，不是空壳");
      assert.ok(h.root.querySelector('[data-field="workbench-values-link"]'), "返回后页头入口仍可用");
      assert.equal(h.root.querySelector('[data-field="values-page"]'), null);
    } finally {
      h.dispose();
    }
  });

  test("页头资源按钮是可达按钮：进入 #/resources 模型强度页，不恢复旧页签或旧锚点", async () => {
    const h = await mountValues({ hash: "#/projects", fetch: stateFetch(emptyState()) });
    try {
      const entry = h.root.querySelector('[data-field="workbench-resources-link"]');
      assert.ok(entry, "首屏必须有资源入口");
      assert.equal(entry.tagName, "BUTTON");
      assert.equal(entry.textContent, "资源");
      assert.equal(entry.getAttribute("data-focus-key"), "workbench-resources-link");
      assert.equal(h.root.querySelector('a[href="#/resources"]'), null, "资源入口用原生按钮，不恢复旧锚点");
      assert.equal(h.root.querySelectorAll(".ac-tab[data-zone]").length, 0, "资源入口不复活旧一级页签");
      clickHandler(entry);
      await flushMicrotasks();
      assert.equal(h.win.location.hash, "#/resources");
      assert.equal(h.hook.dock.view, "resources");
      assert.equal(h.hook.dock.resourcesTab, "models");
      assert.match(h.root.textContent, /模型强度（按模型覆盖）/);
      assert.equal(h.root.querySelector('[data-field="workbench"]'), null, "资源页不与项目工作台叠渲染");
      assert.equal(h.root.querySelectorAll('.ac-tab[data-zone]').length, 0, "进入资源页不复活旧一级页签");
      assert.equal(h.root.querySelector('a[href="#/resources"]'), null, "资源页内不恢复旧锚点");
      const modelsTab = h.root.querySelector('[data-sec="models"]');
      assert.ok(modelsTab, "资源页应默认落在模型强度页签");
      assert.equal(modelsTab.getAttribute("aria-current"), "true");
    } finally {
      h.dispose();
    }
  });

  test("hash 路由：values 为顶层静态路由（无需 state），非法变体不误认", () => {
    assert.equal(panelModel.buildPanelHash({ name: "values" }), "#/values");
    assert.deepEqual({ ...panelModel.parsePanelHash("#/values") }, { name: "values" });
    for (const stateStatus of ["ok", "pending", "error"]) {
      const res = panelModel.panelRouteNext({ hash: "#/values", stateStatus, view: {}, campaigns: [] });
      assert.equal(res.action, "render");
      assert.equal(res.route.name, "values");
      assert.equal(res.entity, null);
    }
    for (const bad of ["#/values/", "#/values/x", "#/VALUES", "#/values?tab=1"]) {
      assert.equal(panelModel.parsePanelHash(bad), null, "应拒绝非规范 hash：" + bad);
    }
  });

  test("价值观可编辑：六卡字段/行为 0–8 上限；失败保留草稿且不报成功；保存→刷新读回→恢复默认二次确认", async () => {
    const state = emptyState();
    state.values = null;
    let builtinItems = null;
    let rejectSave = true;
    const posts = [];
    const reply = (body, status = 200) => Promise.resolve({
      ok: status < 400,
      status,
      text: () => Promise.resolve(JSON.stringify(body))
    });
    const fetch = (url, init = {}) => {
      const path = new URL(String(url), "http://127.0.0.1:59219").pathname;
      if (/\/api\/values$/.test(path)) {
        const body = JSON.parse(init.body || "{}");
        posts.push({ method: init.method, body });
        if (body.action === "reset") {
          state.values = { source: "builtin", items: builtinItems, corrupt: false };
          return reply({ ok: true, values: state.values });
        }
        if (body.action === "save") {
          if (rejectSave) return reply({ ok: false, code: "invalid_values", error: "第 1 条：名称必须是非空文本", errors: ["第 1 条：名称必须是非空文本"] }, 422);
          state.values = { source: "custom", items: body.items, corrupt: false };
          return reply({ ok: true, values: state.values });
        }
        return reply({ ok: false, code: "values_action_invalid", error: "bad action" }, 400);
      }
      return stateFetch(state)(url);
    };
    const h = await mountValues({ hash: "#/values", fetch });
    try {
      const sourceBadge = () => h.root.querySelector('[data-field="values-source-badge"]');
      const cards = () => h.root.querySelectorAll('[data-field="value-card"]');
      assert.equal(sourceBadge().textContent, "内置默认");
      assert.ok(h.root.querySelector('[data-field="values-reset-btn"]').disabled, "内置默认时恢复按钮不可用");
      assert.doesNotMatch(h.root.textContent, /凭据\/PII|PII 不入库|凭据[^\n]*不入库/, "默认六卡与自检文本不再包含凭据不入库句");

      // 进入编辑：六卡都有四类输入；复制内置默认供 reset 的 mock 状态返回。
      clickHandler(h.root.querySelector('[data-field="values-edit-btn"]'));
      await flushMicrotasks();
      builtinItems = JSON.parse(JSON.stringify(h.hook.dock.valuesDraft));
      assert.equal(cards().length, 6);
      assert.equal(h.root.querySelectorAll('[data-field="value-edit-name"]').length, 6);
      assert.equal(h.root.querySelectorAll('[data-field="value-edit-core"]').length, 6);
      assert.equal(h.root.querySelectorAll('[data-field="value-edit-counter"]').length, 6);
      assert.equal(h.root.querySelectorAll('[data-field="value-edit-behavior"]').length, 20);

      // 可观察行为可以增删，但不能越过 8 条上限：3→8 后加按钮消失；逐个删回 3 后加按钮回来。
      for (let i = 0; i < 5; i += 1) {
        clickHandler(cards()[0].querySelector('[data-field="value-edit-add-behavior"]'));
        await flushMicrotasks();
      }
      assert.equal(cards()[0].querySelectorAll('[data-field="value-edit-behavior"]').length, 8);
      assert.equal(cards()[0].querySelector('[data-field="value-edit-add-behavior"]'), null, "达到 8 条后不再显示添加入口");
      assert.match(cards()[0].textContent, /已达 8 条上限/);
      for (let i = 0; i < 5; i += 1) {
        const removes = cards()[0].querySelectorAll('[data-field="value-edit-remove-behavior"]');
        clickHandler(removes[removes.length - 1]);
        await flushMicrotasks();
      }
      assert.equal(cards()[0].querySelectorAll('[data-field="value-edit-behavior"]').length, 3);
      assert.ok(cards()[0].querySelector('[data-field="value-edit-add-behavior"]'), "删回上限以下后可继续添加");

      const fireInput = (el, value) => {
        assert.ok(el, "要输入的元素不存在");
        el.value = value;
        const handlers = el.listeners && el.listeners.get ? el.listeners.get("input") : null;
        assert.ok(handlers && handlers.length, "输入框没有 input 监听器");
        handlers[0]({ target: el });
      };
      const inputs = () => h.root.querySelectorAll('[data-field="value-edit-name"]');
      fireInput(inputs()[0], "实事求真");
      fireInput(h.root.querySelectorAll('[data-field="value-edit-core"]')[0], "先证据，后结论");
      fireInput(h.root.querySelectorAll('[data-field="value-edit-behavior"]')[0], "写清事实与推断");
      fireInput(h.root.querySelectorAll('[data-field="value-edit-counter"]')[0], "拍脑袋定结论");

      // 第一次保存失败（422）：不报成功、仍在编辑、草稿不丢、旧值不被改写。
      clickHandler(h.root.querySelector('[data-field="values-save-btn"]'));
      await flushMicrotasks();
      assert.equal(posts.length, 1);
      assert.equal(posts[0].method, "POST");
      assert.equal(posts[0].body.action, "save");
      assert.equal(posts[0].body.items[0].name, "实事求真");
      assert.equal(posts[0].body.items[0].core, "先证据，后结论");
      assert.equal(posts[0].body.items[0].behaviors[0], "写清事实与推断");
      assert.equal(posts[0].body.items[0].counter, "拍脑袋定结论");
      assert.ok(posts[0].body.items[0].id === "facts", "提交卡片带固定 id");
      assert.equal(h.hook.dock.valuesEditing, true, "失败后仍在编辑态，草稿保留");
      assert.equal(h.hook.dock.valuesBusy, null);
      assert.match(h.root.querySelector('[data-field="values-error"]').textContent, /名称必须是非空文本/);
      const failedNotice = h.root.querySelector(".ac-notice");
      assert.ok(!failedNotice || !/价值观已保存/.test(failedNotice.textContent), "保存失败不得显示成功提示");
      assert.ok(h.root.querySelector('[data-field="values-edit-btn"]') === null && h.root.querySelector('[data-field="values-save-btn"]'), "编辑态仍保持");
      assert.equal(inputs()[0].value, "实事求真", "重绘后草稿名称回填");

      // 修正后保存成功：页面直接用响应更新为已自定义，并出现真实成功反馈。
      rejectSave = false;
      fireInput(inputs()[0], "实事求真");
      clickHandler(h.root.querySelector('[data-field="values-save-btn"]'));
      await flushMicrotasks();
      assert.equal(posts.length, 2);
      assert.equal(h.hook.dock.valuesEditing, false);
      assert.equal(h.hook.dock.values.source, "custom");
      assert.equal(sourceBadge().textContent, "已自定义");
      assert.equal(cards()[0].querySelector(".ac-value-name").textContent, "实事求真");
      assert.equal(cards()[0].querySelector(".ac-value-core").textContent, "先证据，后结论");
      assert.match(cards()[0].textContent, /写清事实与推断/);
      assert.match(cards()[0].textContent, /拍脑袋定结论/);
      assert.match(h.root.querySelector(".ac-notice").textContent, /价值观已保存/);
      assert.match(h.root.querySelector(".ac-notice").textContent, /之后新组装的各角色价值观上下文/);
      assert.doesNotMatch(h.root.querySelector(".ac-notice").textContent, /之后生成的节点|子代理提示词|受管 lead 提示词/, "成功提示不得夸大或沿用旧覆盖范围");
      assert.equal(h.root.querySelector('[data-field="values-reset-btn"]').disabled, false, "自定义后可恢复默认");

      // 下一次 state 拉取（刷新/轮询/重开面板）读回保存值。
      await h.hook.loadState({ quiet: true });
      await flushMicrotasks();
      assert.equal(h.hook.dock.values.source, "custom");
      assert.equal(h.hook.dock.values.items[0].name, "实事求真");
      assert.equal(cards()[0].querySelector(".ac-value-name").textContent, "实事求真");

      // 恢复默认：第一次点击只进入二次确认，不发请求；确认后才真正 POST reset。
      clickHandler(h.root.querySelector('[data-field="values-reset-btn"]'));
      await flushMicrotasks();
      assert.equal(posts.length, 2, "恢复默认必须二次确认");
      assert.ok(h.root.querySelector('[data-field="values-reset-confirm"]'));
      assert.ok(h.root.querySelector('[data-field="values-reset-cancel"]'));
      clickHandler(h.root.querySelector('[data-field="values-reset-confirm"]'));
      await flushMicrotasks();
      assert.equal(posts.length, 3);
      assert.equal(posts[2].method, "POST");
      assert.deepEqual(posts[2].body, { action: "reset" });
      assert.equal(h.hook.dock.values.source, "builtin");
      assert.equal(sourceBadge().textContent, "内置默认");
      assert.equal(cards()[0].querySelector(".ac-value-name").textContent, "实事求是");
      assert.match(h.root.querySelector(".ac-notice").textContent, /已恢复内置默认价值观/);
      assert.doesNotMatch(h.root.querySelector(".ac-notice").textContent, /之后生成的提示词/, "恢复默认可否覆盖范围与新边界一致");
      assert.ok(h.root.querySelector('[data-field="values-reset-btn"]').disabled);
      assert.equal(h.root.querySelector('[data-field="values-reset-confirm"]'), null);
    } finally {
      h.dispose();
    }
  });

  test("常驻红线移入价值观页可编辑：默认/编辑/失败保留草稿/保存→刷新读回/恢复默认二次确认，所有页面不再有顶部横幅", async () => {
    const state = emptyState();
    state.values = null;
    state.standingRules = null;
    const posts = [];
    let rejectSave = true;
    let builtinTitle = "";
    let builtinText = "";
    const reply = (body, status = 200) => Promise.resolve({
      ok: status < 400,
      status,
      text: () => Promise.resolve(JSON.stringify(body)),
    });
    const fetch = (url, init = {}) => {
      const path = new URL(String(url), "http://127.0.0.1:59219").pathname;
      if (/\/api\/standing-rules$/.test(path)) {
        const body = JSON.parse(init.body || "{}");
        posts.push({ method: init.method, body });
        if (body.action === "reset") {
          state.standingRules = { source: "builtin", items: [{ id: "feishu-human-outreach-consent", title: builtinTitle, text: builtinText }], corrupt: false };
          return reply({ ok: true, standingRules: state.standingRules });
        }
        if (body.action === "save") {
          if (rejectSave) return reply({ ok: false, code: "invalid_standing_rules", error: "红线原文必须是非空文本", errors: ["红线原文必须是非空文本"] }, 422);
          state.standingRules = {
            source: "custom",
            items: [{ id: "feishu-human-outreach-consent", title: body.items[0].title, text: body.items[0].text }],
            corrupt: false,
          };
          return reply({ ok: true, standingRules: state.standingRules });
        }
        return reply({ ok: false, code: "standing_rules_action_invalid", error: "bad action" }, 400);
      }
      return stateFetch(state)(url);
    };
    const h = await mountValues({ hash: "#/values", fetch });
    try {
      const editor = () => h.root.querySelector('[data-field="standing-rules-editor"]');
      const sourceBadge = () => editor().querySelector('[data-field="standing-rules-source-badge"]');
      const resetBtn = () => editor().querySelector('[data-field="standing-rules-reset-btn"]');
      const editBtn = () => editor().querySelector('[data-field="standing-rules-edit-btn"]');
      assert.equal(h.root.querySelectorAll('[data-field="standing-rules-editor"]').length, 1, "红线编辑器唯一挂在价值观页");
      assert.equal(h.root.querySelector('[data-field="standing-rule"]'), null, "旧顶部横幅不再渲染");
      builtinTitle = editor().querySelector(".ac-standing-editor-title").textContent;
      builtinText = editor().querySelector(".ac-standing-editor-text").textContent;
      assert.equal(builtinTitle, "对外发 IM 消息红线");
      assert.match(builtinText, /任何 agent 未经用户本人逐次明确同意，不得通过 IM 向他人\/群组发消息或代发/);
      assert.match(editor().querySelector(".ac-value-edit-hint").textContent,
        /只更新本机常驻红线配置与之后新组装的受管角色提示词上下文/,
        "红线卡须如实说明注入到之后新组装的受管角色提示词上下文");
      assert.match(editor().querySelector(".ac-value-edit-hint").textContent, /原生工作子代理/);
      assert.equal(sourceBadge().textContent, "内置默认");
      assert.equal(resetBtn().disabled, true, "内置默认时恢复默认禁用");
      assert.ok(editBtn(), "内置默认也可进入编辑");
      assert.equal(editBtn().tagName, "BUTTON");
      assert.equal(editor().querySelector('[data-field="standing-rules-edit-title"]'), null, "查看态不渲染标题输入框");
      assert.equal(editor().querySelector('[data-field="standing-rules-edit-text"]'), null, "查看态不渲染原文输入框");
      assert.ok(source.includes(".ac-root .ac-standing-editor .ac-value-edit-input{flex:0 0 auto;height:32px;box-sizing:border-box}"), "红线标题输入框不得继承 .ac-input 的竖向 120px flex-basis（真机走查发现会撑成大块空白）");

      clickHandler(editBtn());
      await flushMicrotasks();
      assert.equal(h.root.querySelectorAll('[data-field="standing-rules-editor"]').length, 1);
      const titleInput = () => editor().querySelector('[data-field="standing-rules-edit-title"]');
      const textInput = () => editor().querySelector('[data-field="standing-rules-edit-text"]');
      assert.ok(titleInput() && textInput(), "编辑态只开放标题与原文两个可编辑字段");
      assert.equal(editor().querySelectorAll('[data-field="value-edit-name"]').length, 0, "红线编辑不混入六条价值观字段");
      assert.equal(titleInput().value, builtinTitle);
      assert.equal(textInput().value, builtinText);
      assert.equal(titleInput().maxLength, 80);
      assert.equal(textInput().maxLength, 2000);
      assert.match(editor().textContent, /不承诺技术拦截|不是技术拦截/);
      assert.equal(editor().querySelector('[data-field="standing-rules-reset-btn"]'), null, "编辑态不显示恢复默认");

      const fireInput = (el, value) => {
        assert.ok(el, "要输入的元素不存在");
        el.value = value;
        const handlers = el.listeners && el.listeners.get ? el.listeners.get("input") : null;
        assert.ok(handlers && handlers.length, "输入框没有 input 监听器");
        handlers[0]({ target: el });
      };
      fireInput(titleInput(), "对外发送前先请示");
      fireInput(textInput(), "飞书对外发送前核对对象与时机；只按真人用户本人本次明确同意的范围发送。");

      // 首次保存失败：明文错误、草稿保留、不报成功，旧内置默认仍生效。
      clickHandler(editor().querySelector('[data-field="standing-rules-save-btn"]'));
      assert.equal(titleInput().disabled, true, "保存在途时标题输入锁定，避免慢请求期间输入被旧草稿覆盖");
      assert.equal(textInput().disabled, true, "保存在途时原文输入锁定");
      assert.equal(editor().querySelector('[data-field="standing-rules-save-btn"]').disabled, true);
      assert.equal(editor().querySelector('[data-field="standing-rules-cancel-btn"]').disabled, true);
      await flushMicrotasks();
      assert.equal(posts.length, 1);
      assert.equal(posts[0].method, "POST");
      assert.deepEqual(posts[0].body.action, "save");
      assert.deepEqual(posts[0].body.items, [{
        title: "对外发送前先请示",
        text: "飞书对外发送前核对对象与时机；只按真人用户本人本次明确同意的范围发送。",
      }], "提交只带可编辑字段，不向人类暴露内部 id/version");
      assert.equal(h.hook.dock.standingRulesEditing, true);
      assert.equal(h.hook.dock.standingRulesBusy, null);
      assert.equal(h.hook.dock.standingRulesError, "红线原文必须是非空文本");
      assert.match(editor().querySelector('[data-field="standing-rules-error"]').textContent, /保存未生效：红线原文必须是非空文本/);
      assert.equal(titleInput().value, "对外发送前先请示", "失败重绘仍保留标题草稿");
      assert.equal(textInput().value, "飞书对外发送前核对对象与时机；只按真人用户本人本次明确同意的范围发送。", "失败重绘仍保留原文草稿");
      const failedNotice = h.root.querySelector(".ac-notice");
      assert.ok(!failedNotice || !/常驻红线已保存/.test(failedNotice.textContent));
      assert.equal(h.hook.dock.standingRules, null, "失败不改已确认快照");

      // 修正后保存成功：立即可见新内容与来源，草稿清空。
      rejectSave = false;
      clickHandler(editor().querySelector('[data-field="standing-rules-save-btn"]'));
      await flushMicrotasks();
      assert.equal(posts.length, 2);
      assert.equal(h.hook.dock.standingRulesEditing, false);
      assert.equal(h.hook.dock.standingRulesBusy, null);
      assert.equal(h.hook.dock.standingRules.source, "custom");
      assert.equal(sourceBadge().textContent, "已自定义");
      assert.equal(editor().querySelector(".ac-standing-editor-title").textContent, "对外发送前先请示");
      assert.equal(editor().querySelector(".ac-standing-editor-text").textContent, "飞书对外发送前核对对象与时机；只按真人用户本人本次明确同意的范围发送。");
      assert.equal(editor().querySelector('[data-field="standing-rules-error"]'), null);
      assert.equal(resetBtn().disabled, false, "自定义后可恢复默认");
      assert.match(h.root.querySelector(".ac-notice").textContent, /常驻红线已保存/);
      assert.match(h.root.querySelector(".ac-notice").textContent, /历史证据与账本不改写/);
      assert.doesNotMatch(editor().textContent, /feishu-human-outreach-consent|（id=|· v\d+/, "DOM 不暴露内部 id/version");
      assert.equal(editor().getAttribute("data-rule-id"), null);
      assert.equal(editor().getAttribute("data-rule-version"), null);

      // 刷新/轮询拉 state 读回保存值，仍保持自定义与可再次编辑。
      await h.hook.loadState({ quiet: true });
      await flushMicrotasks();
      assert.equal(h.hook.dock.standingRules.source, "custom");
      assert.equal(editor().querySelector(".ac-standing-editor-title").textContent, "对外发送前先请示");
      assert.equal(sourceBadge().textContent, "已自定义");

      // 恢复默认必须二次确认：点开/取消都不 POST；点确认才发 reset。
      clickHandler(resetBtn());
      await flushMicrotasks();
      assert.equal(posts.length, 2, "第一次点击只进入确认");
      assert.ok(editor().querySelector('[data-field="standing-rules-reset-confirm"]'));
      clickHandler(editor().querySelector('[data-field="standing-rules-reset-cancel"]'));
      await flushMicrotasks();
      assert.equal(posts.length, 2, "取消恢复不发请求");
      assert.equal(editor().querySelector('[data-field="standing-rules-reset-confirm"]'), null);
      assert.equal(h.hook.dock.standingRules.source, "custom");
      clickHandler(resetBtn());
      await flushMicrotasks();
      clickHandler(editor().querySelector('[data-field="standing-rules-reset-confirm"]'));
      assert.equal(editor().querySelector('[data-field="standing-rules-edit-btn"]').disabled, true, "恢复默认在途时不得另起编辑");
      assert.equal(editor().querySelector('[data-field="standing-rules-reset-confirm"]').disabled, true);
      assert.equal(editor().querySelector('[data-field="standing-rules-reset-cancel"]').disabled, true);
      await flushMicrotasks();
      await flushMicrotasks();
      assert.equal(posts.length, 3);
      assert.deepEqual(posts[2], { method: "POST", body: { action: "reset" } });
      assert.equal(h.hook.dock.standingRules.source, "builtin");
      assert.equal(sourceBadge().textContent, "内置默认");
      assert.equal(editor().querySelector(".ac-standing-editor-title").textContent, builtinTitle);
      assert.equal(editor().querySelector(".ac-standing-editor-text").textContent, builtinText);
      assert.equal(resetBtn().disabled, true);
      assert.match(h.root.querySelector(".ac-notice").textContent, /已恢复内置默认常驻红线/);

      // 编辑中取消恢复已确认快照，不保留未保存草稿，更不改变服务端值。
      clickHandler(editBtn());
      await flushMicrotasks();
      fireInput(titleInput(), "不保存的标题");
      clickHandler(editor().querySelector('[data-field="standing-rules-cancel-btn"]'));
      await flushMicrotasks();
      assert.equal(h.hook.dock.standingRulesEditing, false);
      assert.equal(h.hook.dock.standingRulesDraft, null);
      assert.equal(editor().querySelector(".ac-standing-editor-title").textContent, builtinTitle);
      assert.equal(posts.length, 3, "取消编辑不发请求");
    } finally {
      h.dispose();
    }
  });
});
