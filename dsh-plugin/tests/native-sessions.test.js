import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_NATIVE_TITLE_MAX_BYTES,
  applyNativeSessionTitles,
  buildNativeSessionTitle,
  checkNativeWorkspaceConsistency,
  collectNativeTitleTargets,
  nativeSessionAvailability,
  readNativeSessionFacts,
} from "../lib/native-sessions.js";

function titleSnapshot(title, eventSeq, source = "user") {
  return { title, messageSeqs: [], source: { kind: source }, eventSeq, updatedAt: 1790000000000 };
}

function fakeHost({ snapshots = [], liveSessions = null, rows = [], listFails = false, registry = null } = {}) {
  const snap = new Map(snapshots.map((item) => [item.sessionId, item.snapshot]));
  const live = new Map();
  if (liveSessions === null) {
    for (const item of snapshots) live.set(item.sessionId, { id: item.sessionId, header: { id: item.sessionId } });
    for (const row of rows) {
      if (row && row.sessionId && !live.has(row.sessionId)) live.set(row.sessionId, { id: row.sessionId, header: { id: row.sessionId } });
    }
  } else {
    for (const session of liveSessions) live.set(session.id, session);
  }
  const calls = { rename: [], controllerRename: [], list: 0, controllerList: 0, getTitle: 0 };
  const sessions = {
    get(id) { return live.get(id); },
    list() { calls.list += 1; return [...live.values()]; },
  };
  const sessionTitle = {
    get(session) {
      calls.getTitle += 1;
      assert.equal(sessions.get(session.id), session, "读标题必须是 live store 的同一对象");
      return snap.get(session.id) || null;
    },
    rename(session, title) {
      assert.equal(sessions.get(session.id), session, "rename 只接受 live store 的同一对象");
      if (!title.trim()) throw new Error("title invalid");
      if (title === "REJECT") throw new Error("host says no");
      calls.rename.push({ sessionId: session.id, session, title });
      const next = titleSnapshot(title, 42 + calls.rename.length);
      snap.set(session.id, next);
      return next;
    },
  };
  const controller = {
    async list(request, signal) {
      calls.controllerList += 1;
      if (listFails) throw new Error("projection read failed");
      return { items: rows };
    },
    async rename() { calls.controllerRename.push([...arguments]); throw new Error("controller.rename 不应被调用"); },
  };
  const ctx = {
    get(name) {
      if (name === "sessions") return sessions;
      if (name === "sessionTitle") return sessionTitle;
      if (name === "sessionController") return controller;
      if (name === "workspaceRegistry") return registry;
      return undefined;
    },
  };
  return { ctx, calls, snap, sessions, sessionTitle };
}

describe("0044 S1 原生会话语义标题 helper（真实宿主 API 形状）", () => {
  test("标题含项目/工作/角色，按 UTF-8 字节预算截断且三段都不丢失", () => {
    const title = buildNativeSessionTitle({
      projectName: "项目甲\n 健康检查",
      workName: "把交付流程梳理成可验证的步骤并保留证据",
      role: "独立验收员",
    });
    assert.match(title, /^项目:/);
    assert.match(title, /｜工作:/);
    assert.match(title, /｜角色:/);
    assert.ok(title.includes("健康检查"));
    assert.ok(title.includes("独立验收员"));
    assert.ok(Buffer.byteLength(title, "utf8") <= DEFAULT_NATIVE_TITLE_MAX_BYTES);
    assert.equal(buildNativeSessionTitle({ projectName: "", workName: "w", role: "r" }), null);
    assert.equal(buildNativeSessionTitle({ projectName: "p", workName: "w" }), null);
    assert.equal(buildNativeSessionTitle({ projectName: "p", workName: "w", role: "r", maxBytes: 20 }), null);
    assert.ok(Buffer.byteLength(buildNativeSessionTitle({
      projectName: "项目".repeat(100), workName: "工作".repeat(100), role: "角色".repeat(30), maxBytes: 60,
    }), "utf8") <= 60);
  });

  test("只对 live 会话调用 sessionTitle.rename，成功以宿主返回 snapshot 为据并读回；不调用 controller.rename", () => {
    const host = fakeHost({
      snapshots: [{ sessionId: "s-live", snapshot: titleSnapshot("自动生成的旧标题", 7, "provider") }],
      rows: [{ sessionId: "s-live", running: true, agentAvailable: true, projections: { values: { title: "自动生成的旧标题" } } }],
    });
    const target = { sessionId: "s-live", projectName: "项目甲", workName: "梳理交付流程", role: "worker", taskId: "t-1" };
    const report = applyNativeSessionTitles(host.ctx, [target]);
    assert.equal(report.available, true);
    assert.equal(report.ok, true);
    assert.equal(report.applied.length, 1);
    assert.equal(host.calls.rename.length, 1);
    assert.equal(host.calls.rename[0].sessionId, "s-live");
    assert.match(host.calls.rename[0].title, /^项目:项目甲｜角色:worker｜工作:梳理交付流程$/);
    assert.equal(report.applied[0].status, "renamed");
    assert.equal(report.applied[0].title, host.calls.rename[0].title, "回执标题来自宿主 snapshot");
    assert.equal(report.applied[0].eventSeq, 43);
    assert.equal(report.applied[0].verified, true);
    assert.equal(report.applied[0].taskId, "t-1");
    assert.equal(host.calls.controllerRename.length, 0, "不得走可能激活冷 Agent 的 controller.rename");
    assert.equal(host.calls.controllerList, 0, "写标题 helper 不读取全量列表");

    const second = applyNativeSessionTitles(host.ctx, [target]);
    assert.equal(second.applied.length, 0);
    assert.equal(second.unchanged.length, 1);
    assert.equal(host.calls.rename.length, 1, "相同标题幂等，不重复写日志");
  });

  test("非 live/缺字段/重复目标/宿主拒绝均不假定成功，逐条结构化回执", () => {
    const host = fakeHost({ rows: [] });
    let report = applyNativeSessionTitles(host.ctx, [
      { sessionId: "s-not-live", projectName: "项目", workName: "工作", role: "verifier" },
      { sessionId: "s-missing", projectName: "项目", workName: "", role: "worker" },
    ]);
    assert.equal(report.ok, true, "没有写入失败，只有跳过");
    assert.equal(report.applied.length, 0);
    assert.equal(report.skipped.length, 2);
    assert.equal(report.skipped.some((item) => item.reason === "session_not_live"), true);
    assert.equal(report.skipped.some((item) => item.reason === "invalid_title_target"), true);
    assert.equal(host.calls.rename.length, 0);

    const live = fakeHost({ snapshots: [{ sessionId: "s-dup", snapshot: titleSnapshot("自动", 1, "provider") }] });
    report = applyNativeSessionTitles(live.ctx, [
      { sessionId: "s-dup", projectName: "项目", workName: "工作甲", role: "worker" },
      { sessionId: "s-dup", projectName: "项目", workName: "工作乙", role: "verifier" },
    ]);
    assert.equal(live.calls.rename.length, 0, "一个会话两个冲突标题时 fail-closed，不猜最后一条");
    assert.equal(report.skipped.some((item) => item.reason === "duplicate_session_target"), true);
    assert.equal(report.applied.length, 0);

    const reject = fakeHost({ snapshots: [{ sessionId: "s-reject", snapshot: titleSnapshot("自动", 1, "provider") }] });
    // fakeHost.rename 只拒绝字面 REJECT；把 bootstrap 目标做成不可达标题的方式是替换服务方法，保持真实回执语义。
    reject.sessionTitle.rename = () => { throw new Error("session title rejected"); };
    report = applyNativeSessionTitles(reject.ctx, [
      { sessionId: "s-reject", projectName: "项目", workName: "工作", role: "worker" },
    ]);
    assert.equal(report.ok, false);
    assert.equal(report.applied.length, 0);
    assert.equal(report.failed.length, 1);
    assert.match(report.failed[0].reason, /^rename_rejected:/);
  });

  test("服务缺失返回 available=false，不造成功回执", () => {
    const report = applyNativeSessionTitles({ get() { return undefined; } }, [
      { sessionId: "s-x", projectName: "项目", workName: "工作", role: "worker" },
    ]);
    assert.equal(report.available, false);
    assert.equal(report.ok, false);
    assert.match(report.reason, /unavailable/);
    assert.deepEqual(report.applied, []);
    assert.equal(report.counts.targets, 1);
    assert.equal(applyNativeSessionTitles(null, []).available, false);
  });

  test("人工自定义标题默认保留；本 helper 的语义标题可更新；显式 overwriteUserTitle 才覆盖", () => {
    const custom = fakeHost({ snapshots: [{ sessionId: "s-human", snapshot: titleSnapshot("用户亲手起的标题", 5, "user") }] });
    let report = applyNativeSessionTitles(custom.ctx, [
      { sessionId: "s-human", projectName: "项目", workName: "工作", role: "worker" },
    ]);
    assert.equal(custom.calls.rename.length, 0);
    assert.equal(report.preserved.length, 1);
    assert.equal(report.preserved[0].reason, "human_title_preserved");
    assert.equal(report.ok, true);
    report = applyNativeSessionTitles(custom.ctx, [
      { sessionId: "s-human", projectName: "项目", workName: "工作", role: "worker" },
    ], { overwriteUserTitle: true });
    assert.equal(custom.calls.rename.length, 1);
    assert.equal(report.applied.length, 1);

    const managed = fakeHost({ snapshots: [{ sessionId: "s-managed", snapshot: titleSnapshot("项目:旧项目｜角色:worker｜工作:旧工作", 9, "user") }] });
    report = applyNativeSessionTitles(managed.ctx, [
      { sessionId: "s-managed", projectName: "新项目", workName: "新工作", role: "worker" },
    ]);
    assert.equal(managed.calls.rename.length, 1, "此格式是 helper 自己写过的标题，可随项目/工作更新");
    assert.equal(report.preserved.length, 0);
    assert.equal(report.applied.length, 1);
  });

  test("原生会话事实只读：sessionController.list 的 running/agentAvailable/title/cwd 原样带出，不写入、不激活", async () => {
    const host = fakeHost({
      snapshots: [{ sessionId: "s-live-no-hint", snapshot: titleSnapshot("live get 标题", 3, "provider") }],
      liveSessions: [{ id: "s-live", header: { id: "s-live" } }, { id: "s-live-no-hint", header: { id: "s-live-no-hint" } }],
      registry: {
        list: () => [{ id: "ws-a", defaultEnvironmentId: "env-ws-a", title: "项目甲" }],
        environments: { mainDirectory: (envId) => (envId === "env-ws-a" ? "/proj/a" : "") },
      },
      rows: [
        {
          sessionId: "s-live", running: true, agentAvailable: true, blank: false, updatedAt: 1790000000100,
          origin: "subagent", parentSessionId: "s-parent", cwd: "/proj/a",
          projections: { kind: "sequenced", asOfSeq: 9, values: { title: "项目甲｜worker｜梳理交付" } },
        },
        { sessionId: "s-live-no-hint", running: false, agentAvailable: true, updatedAt: "2026-12-22T06:00:00.000Z" },
        { sessionId: "s-cold", running: false, agentAvailable: false, cwd: "/somewhere/else" },
        { sessionId: "s-unknown" },
      ],
    });
    const facts = await readNativeSessionFacts(host.ctx, {
      projects: [{ id: "project:project-a", workspaceId: "ws-a", name: "项目甲", workspacePath: "/proj/a" }],
    });
    assert.equal(facts.available, true);
    assert.equal(facts.source, "sessionController.list");
    assert.equal(host.calls.controllerList, 1);
    assert.equal(host.calls.rename.length, 0, "读事实绝不改标题");
    assert.equal(host.calls.list, 0, "优先使用 controller.list 摘要");
    const byId = new Map(facts.sessions.map((fact) => [fact.sessionId, fact]));
    assert.equal(byId.get("s-live").title, "项目甲｜worker｜梳理交付");
    assert.equal(byId.get("s-live").running, true);
    assert.equal(byId.get("s-live").agentAvailable, true);
    assert.equal(byId.get("s-live").origin, "subagent");
    assert.equal(byId.get("s-live").parentSessionId, "s-parent");
    assert.equal(byId.get("s-live").live, true);
    assert.equal(byId.get("s-live").workspaceId, "ws-a", "cwd 精确匹配项目路径才带出项目归组");
    assert.equal(byId.get("s-live").projectId, "project:project-a");
    assert.equal(byId.get("s-live").registeredWorkspaceId, "ws-a", "只从宿主 workspaceRegistry.list 读注册归属");
    assert.equal(byId.get("s-live").workspaceRegistryMatch, "exact");
    assert.equal(facts.workspaceRegistry.available, true);
    assert.equal(byId.get("s-live-no-hint").title, "live get 标题", "summary 无 title hint 时回退到 live 标题投影");
    assert.equal(byId.get("s-cold").live, false);
    assert.equal("title" in byId.get("s-cold"), false, "没读到标题时不造标题");
    assert.equal("running" in byId.get("s-unknown"), false, "缺状态字段不补造");
    assert.equal(nativeSessionAvailability(byId.get("s-live")), "running");
    assert.equal(nativeSessionAvailability(byId.get("s-live-no-hint")), "idle");
    assert.equal(nativeSessionAvailability(byId.get("s-cold")), "persisted");
    assert.equal(nativeSessionAvailability(byId.get("s-unknown")), "persisted", "宿主 sessions store 不在内存时只按持久会话归类");
    assert.equal(nativeSessionAvailability({ sessionId: "s-no-facts" }), "unknown");
    assert.equal(checkNativeWorkspaceConsistency(byId.get("s-live"), { projectPath: "/proj/a" }).consistent, true);
    assert.equal(checkNativeWorkspaceConsistency(byId.get("s-cold"), { projectPath: "/proj/a" }).consistent, false);
    assert.match(checkNativeWorkspaceConsistency(byId.get("s-cold"), { projectPath: "/proj/a" }).gap, /未精确命中/);
    assert.equal(checkNativeWorkspaceConsistency(byId.get("s-live-no-hint")).consistent, null);
    assert.match(checkNativeWorkspaceConsistency(byId.get("s-live-no-hint")).gap, /缺少真实 cwd/);
    assert.equal(checkNativeWorkspaceConsistency(byId.get("s-live"), { projectPath: "/proj/b" }).consistent, false);
  });

  test("controller.list 失败/服务缺失返回 available=false；sessions.list 回退也只读", async () => {
    const failed = fakeHost({ listFails: true, rows: [] });
    let facts = await readNativeSessionFacts(failed.ctx);
    assert.equal(facts.available, false);
    assert.equal(facts.source, "sessionController.list");
    assert.match(facts.reason, /^session_controller_list_failed:/);
    assert.deepEqual(facts.sessions, []);
    assert.equal(failed.calls.rename.length, 0);

    const ctxNoController = {
      get(name) {
        if (name === "sessions") return {
          list: () => [{ id: "s-live-1", header: { id: "s-live-1", cwd: "/x", origin: "subagent", createdAt: "2026-12-22T01:00:00.000Z" } }],
          get: (id) => (id === "s-live-1" ? { id: "s-live-1", header: { id: "s-live-1" } } : undefined),
        };
        if (name === "sessionTitle") return { get: () => titleSnapshot("sessions.list 标题", 2, "provider") };
        return undefined;
      },
    };
    facts = await readNativeSessionFacts(ctxNoController);
    assert.equal(facts.available, true);
    assert.equal(facts.source, "sessions.list");
    assert.equal(facts.sessions.length, 1);
    assert.equal(facts.sessions[0].title, "sessions.list 标题");
    assert.equal(facts.sessions[0].live, true);
    assert.equal(facts.sessions[0].cwd, "/x");
    assert.equal("running" in facts.sessions[0], false, "无 agents 服务时不推断运行状态");

    facts = await readNativeSessionFacts({});
    assert.equal(facts.available, false);
    assert.equal(facts.reason, "native_session_services_unavailable");
    assert.deepEqual(facts.sessions, []);
  });
});

describe("0044 S1 从统一投影收集真实会话标题目标", () => {
  test("只收投影里真实存在的 sessionId，按来源给角色；不伪造 worker/verifier 会话", () => {
    const projection = {
      projects: [
        {
          id: "project:ws-a", workspaceId: "ws-a", name: "项目甲", goal: "提升试点结果",
          owner: { kind: "session", id: "s-projectOwner", name: "项目负责人" },
          teams: [{ id: "team-1", name: "交付组", charter: "负责交付验收", leaderSessionId: "s-lead", status: "active" }],
        },
      ],
      workCards: [
        { source: "campaign", taskId: "c-1", itemId: "c-1", workspaceId: "ws-a", title: "梳理流程", sessionId: "s-projectOwner", state: "running" },
        { source: "team_assignment", taskId: "team:team-1", itemId: "a-1", workspaceId: "ws-a", teamId: "team-1", title: "交办目标", sessionId: "s-lead", state: "running" },
        { source: "campaign", taskId: "c-no-session", itemId: "c-no-session", workspaceId: "ws-a", title: "没有会话", state: "open" },
      ],
    };
    const targets = collectNativeTitleTargets(projection);
    const byId = new Map(targets.map((target) => [target.sessionId, target]));
    assert.equal(byId.size, 2, "同一 session 的 campaign owner 与 project owner 不重复");
    assert.equal(byId.get("s-projectOwner").projectName, "项目甲");
    assert.equal(byId.get("s-projectOwner").role, "项目负责人");
    assert.equal(byId.get("s-projectOwner").workName, "梳理流程");
    assert.equal(byId.get("s-projectOwner").taskId, "c-1");
    assert.equal(byId.get("s-lead").role, "常驻Leader");
    assert.equal(byId.get("s-lead").workName, "交办目标");
    assert.equal(targets.some((target) => target.role === "worker" || target.role === "verifier"), false);
    assert.ok(targets.every((target) => target.sessionId && target.projectName && target.workName && target.role));
    assert.deepEqual(collectNativeTitleTargets(null), []);
  });
});
