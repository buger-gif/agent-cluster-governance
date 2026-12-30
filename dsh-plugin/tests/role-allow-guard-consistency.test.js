// 回归：allow 内工具不得被隐藏探针/residual guard 误伤；own 层不受 restrict 过滤的宿主语义下同样成立。
import test from "node:test";
import assert from "node:assert/strict";
import {
  applyManagedWhitelistSync, mustHideProbesFor, residualGuardTargets,
  specForRoleProfile, EMERGENCY_DENY_BY_PROFILE,
} from "../lib/role-surface.js";
import { MANAGED_ROLE_ALLOW_CANDIDATES } from "../lib/role-tool-profile.js";

const CATALOG = [...new Set([
  "bash", "read", "write", "edit", "apply_patch", "glob", "grep", "web_fetch", "web_search",
  "subagent", "subagent_fork", "send_message", "list_agents", "interrupt_agent", "workflow", "run_code",
  "cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send",
  "ask_user_question", "present", "session_send", "session_list", "workspace_open", "workspace_list",
  "plugin_manager", "cordis_inspect", "get_goal", "create_goal", "update_goal",
  "schedule_create", "schedule_edit", "schedule_list", "schedule_view", "im_watch", "im_memory",
  "skill", "job_output", "job_kill", "job_list", "todo_write", "read_image",
  "wait_agent", "list_subagent_models",
])];

function makeBaseTaskParameters() {
  const props = { action: { type: "string", enum: ["plan", "start", "next", "complete", "report", "view", "list", "stop", "resume"] } };
  for (const p of [
    "goal", "doneWhen", "model", "boundary", "teamId", "planId", "items", "schedule", "gates",
    "workspaceId", "objective", "reason", "writeScope", "expiresAt", "sponsor",
    "taskId", "claimId", "itemId", "result", "summary", "evidence", "changedFiles",
    "kind", "text", "metric", "key", "label", "value", "unit", "asOf", "northStar", "northStars", "funnel",
    "limit", "sinceSeq", "status", "include_team_assignments",
  ]) props[p] = { type: "string" };
  return { type: "object", properties: props, required: ["action"], additionalProperties: false };
}

/**
 * 贴近真实 dsh-tools 的 mock：own 层优先且不受 restrict 过滤；getAll 返回 own 可见 + 未被裁掉的 inherited；
 * checkGuard 逐个执行 guard 返回第一个非空 verdict。
 */
function makeTools({ ownTools = [], restrictNoop = false } = {}) {
  const inherited = new Map(CATALOG.map((name) => [
    name, name === "cluster_task" ? { name, description: "base", parameters: makeBaseTaskParameters() } : { name, description: name },
  ]));
  const own = new Map(ownTools.map((def) => {
    const normalized = typeof def === "string" ? { name: def, description: def } : def;
    return [normalized.name, normalized];
  }));
  const layers = [];
  const guards = [];
  const tools = {
    restrict(filter) {
      const layer = { allow: filter?.allow ? new Set(filter.allow) : null, deny: new Set(filter?.deny || []) };
      if (!restrictNoop) layers.push(layer);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const i = layers.indexOf(layer);
        if (i >= 0) layers.splice(i, 1);
      };
    },
    register(definition) {
      const previous = own.get(definition.name);
      own.set(definition.name, definition);
      return () => {
        if (own.get(definition.name) !== definition) return;
        if (previous) own.set(definition.name, previous);
        else own.delete(definition.name);
      };
    },
    guard(fn) {
      guards.push(fn);
      return () => { const i = guards.indexOf(fn); if (i >= 0) guards.splice(i, 1); };
    },
    get(name) {
      if (own.has(name)) return own.get(name);
      if (!inherited.has(name)) return undefined;
      for (const layer of layers) {
        if (layer.deny.has(name)) return undefined;
        if (layer.allow && !layer.allow.has(name)) return undefined;
      }
      return inherited.get(name);
    },
    getAll() {
      const names = new Set([...inherited.keys(), ...own.keys()]);
      return [...names].filter((name) => this.get(name) !== undefined).map((name) => ({ name }));
    },
    checkGuard(exec) {
      for (const fn of guards) {
        const verdict = fn(exec);
        if (verdict) return verdict;
      }
      return undefined;
    },
    _stats: () => ({ layers: layers.length, own: own.size, guards: guards.length }),
  };
  return tools;
}

function makeAgent(tools, id = "agent-1") {
  return {
    id,
    session: { id, header: { id, cwd: `/tmp/ws-${id}` }, sandboxMode: "workspace-write", approval: "ask", events: [] },
    ctx: { tools, get(name) { return name === "tools" ? tools : null; } },
  };
}

test("ownerSubagentWork：own 层预置 allow 工具时 strict=false/true 都安装成功，allow 全可见且不被 residual guard 禁", () => {
  const allow = MANAGED_ROLE_ALLOW_CANDIDATES.ownerSubagentWork;
  for (const strict of [false, true]) {
    const ownAllow = ["skill", "todo_write", "send_message", "list_agents"];
    const tools = makeTools({ ownTools: ownAllow });
    const agent = makeAgent(tools);
    const receipt = applyManagedWhitelistSync({
      ctx: agent.ctx, agent, sessionId: agent.id, profileKey: "ownerSubagentWork", strict,
    });
    assert.equal(receipt.ok, true, `strict=${strict}: ${receipt.error || receipt.reason}`);
    assert.equal(receipt.profileKey, "ownerSubagentWork");
    for (const name of allow) {
      assert.notEqual(tools.get(name), undefined, `strict=${strict}: allow 工具 ${name} 可见`);
      assert.equal(tools.checkGuard({ name, arguments: {} }), undefined, `strict=${strict}: allow 工具 ${name} 不被 residual guard 禁`);
    }
    for (const name of ownAllow) assert.equal(receipt.guarded.includes(name), false, `strict=${strict}: ${name} 不进 guarded`);
    assert.deepEqual(receipt.guarded.filter((name) => allow.includes(name)), [], `strict=${strict}: guarded ∩ allow 为空`);
    assert.equal(tools.checkGuard({ name: "write", arguments: { path: "work/a.md" } }), undefined);
    assert.equal(tools.checkGuard({ name: "bash", arguments: { command: "echo ok" } }), undefined);
  }
});

test("ownerSubagentWork：不在 allow 的 own 层工具仍可见但被 residual guard 硬拒（strict=false），strict=true 仍 fail-closed", () => {
  const allow = MANAGED_ROLE_ALLOW_CANDIDATES.ownerSubagentWork;
  const tools = makeTools({ ownTools: ["skill", "todo_write", "send_message", "list_agents", "plugin_manager"] });
  const agent = makeAgent(tools);
  const receipt = applyManagedWhitelistSync({
    ctx: agent.ctx, agent, sessionId: agent.id, profileKey: "ownerSubagentWork", strict: false,
  });
  assert.equal(receipt.ok, true, receipt.error || receipt.reason);
  assert.notEqual(tools.get("plugin_manager"), undefined, "own 层工具因宿主 own 豁免仍 get 可见");
  const verdict = tools.checkGuard({ name: "plugin_manager", arguments: { action: "list_plugins" } });
  assert.ok(verdict, "非 allow 的 own 残留必须被 residual guard 拦住");
  assert.equal(verdict.info?.code, "ROLE_TOOL_DENIED");
  assert.ok(receipt.guarded.includes("plugin_manager"));
  for (const name of ["skill", "todo_write", "send_message", "list_agents"]) {
    assert.equal(tools.checkGuard({ name, arguments: {} }), undefined, `${name} 在 allow 内不被禁`);
  }
  assert.deepEqual(receipt.guarded.filter((name) => allow.includes(name)), []);
  assert.equal(receipt.residualVisible.includes("plugin_manager"), true);
  assert.equal(receipt.residualVisible.some((name) => allow.includes(name)), false, "allow 工具不进 receipt.residualVisible");

  // strict 模式下，非 allow 的 own 残留仍按既有 fail-closed 语义回滚，不裸奔泄漏工具面。
  const strictTools = makeTools({ ownTools: ["skill", "plugin_manager"] });
  const strictAgent = makeAgent(strictTools);
  const failed = applyManagedWhitelistSync({
    ctx: strictAgent.ctx, agent: strictAgent, sessionId: strictAgent.id, profileKey: "ownerSubagentWork", strict: true,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "tool_still_visible");
  assert.deepEqual(failed.missing, ["plugin_manager"]);
  assert.equal(strictTools._stats().layers, 0, "失败回滚不留 restrict 层");
  assert.equal(strictTools._stats().guards, 0, "失败回滚不留 guard");
});

test("supervisor：cluster_peer_send/cluster_task 不被 residual guard 禁，非 allow 的 own 残留仍被拦截", () => {
  const allow = MANAGED_ROLE_ALLOW_CANDIDATES.supervisor;
  for (const strict of [false, true]) {
    const tools = makeTools({ ownTools: ["cluster_peer_send", "send_message", "subagent"] });
    const agent = makeAgent(tools);
    const receipt = applyManagedWhitelistSync({
      ctx: agent.ctx, agent, sessionId: agent.id, profileKey: "supervisor", strict,
    });
    assert.equal(receipt.ok, true, `strict=${strict}: ${receipt.error || receipt.reason}`);
    for (const name of allow) {
      assert.notEqual(tools.get(name), undefined, `strict=${strict}: allow 工具 ${name} 可见`);
      assert.equal(tools.checkGuard({ name, arguments: {} }), undefined, `strict=${strict}: allow 工具 ${name} 不被 residual guard 禁`);
    }
    assert.notEqual(tools.get("cluster_peer_send"), undefined);
    assert.notEqual(tools.get("cluster_task"), undefined);
    assert.equal(tools.checkGuard({ name: "cluster_peer_send", arguments: {} }), undefined);
    assert.equal(tools.checkGuard({ name: "cluster_task", arguments: { action: "list" } }), undefined);
    for (const name of ["send_message", "subagent"]) {
      const verdict = tools.checkGuard({ name, arguments: {} });
      assert.ok(verdict, `strict=${strict}: 非 allow 的 own 残留 ${name} 必须被 residual guard 拦住`);
      assert.equal(verdict.info?.code, "ROLE_TOOL_DENIED");
    }
    assert.deepEqual(receipt.guarded.filter((name) => allow.includes(name)), []);
    assert.equal(receipt.residualVisible.some((name) => allow.includes(name)), false);
  }
});

test("全画像静态交叉集：allow ∩ 探针 = ∅、allow ∩ emergency deny = ∅、allow ∩ spec.deny = ∅，residualGuardTargets 不返回 allow/run_code", () => {
  const profiles = [...new Set([...Object.keys(MANAGED_ROLE_ALLOW_CANDIDATES), "preOwner", "ordinary"])];
  for (const profileKey of profiles) {
    const spec = specForRoleProfile(profileKey);
    const allow = MANAGED_ROLE_ALLOW_CANDIDATES[profileKey] || [];
    const specAllow = spec.allow || [];
    const probes = mustHideProbesFor(profileKey);
    for (const name of [...allow, ...specAllow]) {
      assert.equal(probes.has(name), false, `${profileKey}: allow 工具 ${name} 不得进隐藏探针`);
    }
    assert.deepEqual([...probes].filter((name) => allow.includes(name)), [], `${profileKey}: allow ∩ mustHideProbesFor = ∅`);
    assert.deepEqual([...probes].filter((name) => specAllow.includes(name)), [], `${profileKey}: spec.allow ∩ mustHideProbesFor = ∅`);
    const emergency = EMERGENCY_DENY_BY_PROFILE[profileKey] || [];
    assert.deepEqual(allow.filter((name) => emergency.includes(name)), [], `${profileKey}: allow ∩ EMERGENCY_DENY_BY_PROFILE = ∅`);
    const deny = spec.deny || [];
    assert.deepEqual(allow.filter((name) => deny.includes(name)), [], `${profileKey}: allow ∩ spec.deny = ∅`);
    const targets = residualGuardTargets(profileKey, probes, spec.allow);
    assert.deepEqual(targets.filter((name) => specAllow.includes(name)), [], `${profileKey}: residualGuardTargets ∩ spec.allow = ∅`);
    assert.deepEqual(residualGuardTargets(profileKey, allow, spec.allow), [], `${profileKey}: allow 内工具永不进 residual guard`);
    assert.deepEqual(residualGuardTargets(profileKey, ["run_code", ...allow], spec.allow), [], `${profileKey}: run_code 与 allow 均不进 residual guard`);
  }
  // EMERGENCY_DENY_BY_PROFILE 的每个画像键都要与对应 allow 交叉为空（含无 allow 候选的 preOwner/ordinary）。
  for (const profileKey of Object.keys(EMERGENCY_DENY_BY_PROFILE)) {
    const allow = MANAGED_ROLE_ALLOW_CANDIDATES[profileKey] || [];
    assert.deepEqual(
      allow.filter((name) => EMERGENCY_DENY_BY_PROFILE[profileKey].includes(name)),
      [], `${profileKey}: emergency deny ∩ allow = ∅`,
    );
  }
});
