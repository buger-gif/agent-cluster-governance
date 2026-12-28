/**
 * batch0-member-write-guard.test.js — 0047 G4 团队受管成员 writeScope guard 与只读画像传递。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createHost, until } from "./helpers/host.mjs";
import { NodeRunner } from "../lib/runner.js";
import { MANAGED_ROLE_ALLOW_CANDIDATES } from "../lib/role-tool-profile.js";

const WORKER_ALLOW = [...MANAGED_ROLE_ALLOW_CANDIDATES.worker];
const WORKER_READONLY_ALLOW = [...MANAGED_ROLE_ALLOW_CANDIDATES.workerReadonly];

function makeRealHost(options = {}) {
  const host = createHost({ subagents: true, holdTurn: true, ...options });
  host.services.delete("sandbox");
  const controller = host.services.get("sessionController");
  const presets = host.services.get("permissionPresets");
  delete presets.setPreset;
  presets.set = async (session, preset) => {
    host.calls.set.push({ session, preset });
    if (!session || typeof session !== "object") throw new Error("permissionPresets.set 需要 session 对象");
    session.preset = preset;
    return { accepted: true };
  };
  presets.current = async (session) => {
    host.calls.current.push(session);
    return session?.preset ?? null;
  };
  const originalResolve = controller.resolveAgent.bind(controller);
  controller.resolveAgent = async (sessionId) => {
    const resolved = await originalResolve(sessionId);
    const meta = host.sessions.get(sessionId);
    if (!meta) return resolved;
    if (!meta.session) meta.session = { id: sessionId, preset: meta.preset ?? null, header: meta.header || {} };
    return { ...resolved, agent: { ...(resolved?.agent || {}), session: meta.session } };
  };
  return host;
}

function setupTeam(t) {
  const host = makeRealHost();
  const agents = host.services.get("agents");
  const originalGet = agents.get.bind(agents);
  const live = new Map();
  agents.get = (id) => live.get(id) || originalGet(id);
  const runner = new NodeRunner(host.ctx, { config: { nodeTimeoutMs: 60_000 } });
  runner.start();
  t.after(async () => { await runner.dispose(); });
  const subagents = host.services.get("subagents");
  if (subagents && typeof subagents.namesOf !== "function") {
    subagents.namesOf = (agent) => ({ self: agent?.id || null, parent: "lead" });
  }
  const members = new Map();
  function installMember(id, { session = null } = {}) {
    if (session) host.sessions.set(id, session);
    const rec = {
      restrictCalls: [], allowed: null, own: new Map(), guards: [], promptContexts: new Map(),
    };
    const tools = {
      restrict(filter) {
        rec.restrictCalls.push(filter ? { ...filter } : {});
        if (filter?.allow) rec.allowed = new Set(filter.allow);
        return () => {};
      },
      register(definition) {
        rec.own.set(definition.name, definition);
        return () => { if (rec.own.get(definition.name) === definition) rec.own.delete(definition.name); };
      },
      guard(fn) {
        rec.guards.push(fn);
        return () => {
          const index = rec.guards.indexOf(fn);
          if (index >= 0) rec.guards.splice(index, 1);
        };
      },
      get(name) {
        if (rec.own.has(name)) return rec.own.get(name);
        if (rec.allowed && !rec.allowed.has(name)) return undefined;
        return { name };
      },
      getAll() { return [...rec.own.values()]; },
    };
    const systemPrompt = {
      getContextOrder(name) { return name === "SUBAGENT_DELEGATION" ? 120 : undefined; },
      context(spec) {
        if (rec.promptContexts.has(spec.name)) throw new Error(`duplicate prompt context: ${spec.name}`);
        rec.promptContexts.set(spec.name, spec);
        return () => { if (rec.promptContexts.get(spec.name) === spec) rec.promptContexts.delete(spec.name); };
      },
    };
    live.set(id, {
      id, sessionId: id,
      ctx: {
        tools, systemPrompt,
        get: (name) => (name === "tools" ? tools : (name === "systemPrompt" ? systemPrompt : undefined)),
      },
    });
    members.set(id, rec);
    return rec;
  }
  return { host, runner, live, members, installMember };
}

test("G4: 成员 info.writeScope 传入 applyManagedWhitelistSync 并安装写域 guard", async (t) => {
  const { runner, installMember } = setupTeam(t);
  const member = installMember("member-a");
  runner.teams.registerLead({
    leadSessionId: "lead-1", campaignId: "c-1", nodeId: "n-lead", unitId: "u-lead", teamSize: 2, at: Date.now(),
  });
  const result = runner.handleHostSubagentEvent({
    id: "member-a", parentSessionId: "lead-1", provider: "agent-cluster",
    writeScope: ["dirA"],
  }, "start", null);
  assert.equal(result.managed, true);
  assert.equal(result.accepted, true, JSON.stringify(result.surface || result.violation || {}));
  assert.equal(result.surface.ok, true);
  assert.deepEqual(member.restrictCalls[0], { allow: WORKER_ALLOW }, "未声明只读仍用 worker 画像");
  assert.ok(member.guards.length >= 1, "writeScope 应注册写域 guard");
  const inside = member.guards.map((fn) => fn({ name: "write", arguments: { path: "dirA/a.md" } }));
  assert.equal(inside.every((item) => item === undefined), true, "写域内路径应放行");
  const outside = member.guards.map((fn) => fn({ name: "write", arguments: { path: "outside/a.md" } }));
  const denial = outside.find((item) => item && item.reason);
  assert.ok(denial, "写域外路径应被 guard 拒绝");
  assert.match(String(denial.reason), /writeScope/);
  assert.equal(denial.info?.code, "WRITE_SCOPE_DENIED");
});

test("G4: 未声明写域仍按 worker 画像且不误装写域 guard；结构化 boundary.writeScope 传入同样安装", async (t) => {
  const { runner, installMember } = setupTeam(t);
  const member = installMember("member-b");
  runner.teams.registerLead({
    leadSessionId: "lead-2", campaignId: "c-2", nodeId: "n-lead", unitId: "u-lead", teamSize: 2, at: Date.now(),
  });
  const result = runner.handleHostSubagentEvent({
    id: "member-b", parentSessionId: "lead-2", provider: "agent-cluster",
    boundary: { writeScope: ["teamDir"] },
  }, "start", null);
  assert.equal(result.accepted, true);
  assert.ok(member.guards.length >= 1);
  const outside = member.guards.map((fn) => fn({ name: "edit", arguments: { path: "other/x.md" } }));
  assert.ok(outside.find((item) => item?.info?.code === "WRITE_SCOPE_DENIED"));
  const inside = member.guards.map((fn) => fn({ name: "edit", arguments: { path: "teamDir/x.md" } }));
  assert.equal(inside.every((item) => item === undefined), true);
});

test("G4: 显式只读成员使用 workerReadonly 画像并把沙箱设为 read-only", async (t) => {
  const { host, runner, installMember } = setupTeam(t);
  const member = installMember("member-ro", { session: { id: "member-ro", preset: null, header: { cwd: "/tmp" } } });
  runner.teams.registerLead({
    leadSessionId: "lead-3", campaignId: "c-3", nodeId: "n-lead", unitId: "u-lead", teamSize: 2, at: Date.now(),
  });
  const result = runner.handleHostSubagentEvent({
    id: "member-ro", parentSessionId: "lead-3", provider: "agent-cluster", readonly: true,
  }, "start", null);
  assert.equal(result.accepted, true, JSON.stringify(result.surface || result.violation || {}));
  assert.deepEqual(member.restrictCalls[0], { allow: WORKER_READONLY_ALLOW }, "只读成员应使用只读画像");
  for (const forbidden of ["write", "edit", "apply_patch"]) {
    assert.equal(member.allowed.has(forbidden), false, `只读画像不应含 ${forbidden}`);
  }
  await until(
    () => host.calls.set.some((call) => call.session?.id === "member-ro" && call.preset === "read-only"),
    { label: "member readonly sandbox" },
  );
});

test("G4: engine 注入的常驻团队交办写域 hook 也生效（info 无写域时回退结构化团队边界）", async (t) => {
  const { runner, installMember } = setupTeam(t);
  const member = installMember("member-hook");
  runner.teamMemberAccessForLead = (leadSessionId) => (leadSessionId === "lead-hook"
    ? { writeScopes: ["assignmentDir"], readonly: false }
    : null);
  runner.teams.registerLead({
    leadSessionId: "lead-hook", campaignId: "c-hook", nodeId: "n-lead", unitId: "u-lead", teamSize: 2, at: Date.now(),
  });
  const result = runner.handleHostSubagentEvent({
    id: "member-hook", parentSessionId: "lead-hook", provider: "agent-cluster",
  }, "start", null);
  assert.equal(result.accepted, true);
  assert.ok(member.guards.length >= 1, "回退的结构化写域应安装 guard");
  const outside = member.guards.map((fn) => fn({ name: "write", arguments: { path: "elsewhere/a.md" } }));
  assert.ok(outside.find((item) => item?.info?.code === "WRITE_SCOPE_DENIED"));
});