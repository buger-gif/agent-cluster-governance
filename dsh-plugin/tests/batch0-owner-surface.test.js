// Spec 0047 G1/G2：Owner 工具面恢复、受控 send_message、提示段遮蔽与按画像不叠 guard。
import test from "node:test";
import assert from "node:assert/strict";
import {
  applyManagedWhitelistSync, releaseManagedWhitelistForAgent, specForRoleProfile,
} from "../lib/role-surface.js";
import { MANAGED_ROLE_ALLOW_CANDIDATES } from "../lib/role-tool-profile.js";

const OWNER_SEND_DESCRIPTION = "给自己派出的原生子代理发消息（催办/纠偏/补充指令），仅限本人子代理。目标参数按当前工具 schema（通常为 agent，填 list_agents 给出的 name；部分宿主为 agent_id），不发自指或树外会话。";

function baseTaskDef() {
  return {
    name: "cluster_task",
    description: "base",
    parameters: {
      type: "object", additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["plan", "start", "next", "complete", "report", "view", "list", "stop"], description: "base action" },
        goal: { type: "string", description: "goal" }, doneWhen: { type: "string", description: "doneWhen" },
        model: { type: "string", description: "model" }, boundary: { type: "object" }, teamId: { type: "string", description: "team" },
        planId: { type: "string" }, items: { type: "array" }, schedule: { type: "object" }, gates: { type: "array" },
        workspaceId: { type: "string" }, objective: { type: "string" }, reason: { type: "string" }, writeScope: {},
        expiresAt: { type: "string" }, sponsor: { type: "string" }, taskId: { type: "string", description: "task" },
        claimId: { type: "string" }, itemId: { type: "string" }, result: { type: "string" }, summary: { type: "string" },
        evidence: { type: "string", description: "evidence" }, changedFiles: { type: "array" }, kind: { type: "string", description: "kind" },
        text: { type: "string", description: "text" }, metric: { type: "object" }, key: { type: "string" }, label: { type: "string" },
        value: {}, unit: { type: "string" }, asOf: { type: "string" }, northStar: {}, funnel: {}, limit: { type: "integer" },
        sinceSeq: { type: "integer" }, status: { type: "string", description: "status" },
      },
    },
  };
}

function completeDef(name, parameters = { type: "object", properties: {} }) {
  return {
    name, description: `host ${name}`, parameters,
    output: { schema: { type: "object" }, render: () => [] },
    execute: async () => ({ ok: true }),
  };
}

function makeWorld() {
  const names = new Set([
    ...MANAGED_ROLE_ALLOW_CANDIDATES.projectOwner,
    "plugin_manager", "cordis_inspect", "workflow", "get_goal", "create_goal", "update_goal",
    "schedule_create", "schedule_edit", "schedule_list", "schedule_view", "ask_user_question",
    "workspace_open", "subagent_fork", "im_watch", "run_code",
  ]);
  const inherited = new Map();
  for (const name of names) inherited.set(name, { name, description: name });
  inherited.set("cluster_task", baseTaskDef());
  inherited.set("send_message", completeDef("send_message", {
    type: "object", properties: { agent: { type: "string" }, message: { type: "string" } }, required: ["agent", "message"],
  }));
  inherited.set("session_send", completeDef("session_send", { type: "object", properties: { sessionId: { type: "string" }, text: { type: "string" } } }));
  const own = new Map();
  const layers = [];
  const guards = [];
  let restrictCalls = 0;
  let registerCalls = 0;
  const tools = {
    restrict(filter) {
      restrictCalls += 1;
      const layer = { allow: filter?.allow ? new Set(filter.allow) : null, deny: new Set(filter?.deny || []) };
      layers.push(layer);
      let active = true;
      return () => { if (!active) return; active = false; const i = layers.indexOf(layer); if (i >= 0) layers.splice(i, 1); };
    },
    register(definition) {
      registerCalls += 1;
      if (own.has(definition.name)) throw new Error(`duplicate own tool: ${definition.name}`);
      own.set(definition.name, definition);
      return () => { if (own.get(definition.name) === definition) own.delete(definition.name); };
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
      const allNames = new Set([...inherited.keys(), ...own.keys()]);
      return [...allNames].filter((name) => this.get(name) !== undefined).map((name) => ({ name }));
    },
    checkGuard(exec) {
      for (const fn of guards) {
        const verdict = fn(exec);
        if (verdict) return verdict;
      }
      return undefined;
    },
    _stats: () => ({ layers: layers.length, own: own.size, guards: guards.length, restrictCalls, registerCalls }),
  };
  const sp = {
    sections: new Map(), contexts: new Map(), sessionSuppressed: false,
    section(spec) {
      if (sp.sections.has(spec.name)) throw new Error(`duplicate prompt section in scope: ${spec.name}`);
      sp.sections.set(spec.name, spec);
      return () => { if (sp.sections.get(spec.name) === spec) sp.sections.delete(spec.name); };
    },
    context(spec) {
      if (sp.contexts.has(spec.name)) throw new Error(`duplicate prompt context in scope: ${spec.name}`);
      sp.contexts.set(spec.name, spec);
      return () => { if (sp.contexts.get(spec.name) === spec) sp.contexts.delete(spec.name); };
    },
    getSectionOrder(token) {
      return { TOOL_GOAL: 2400, TOOL_WORKFLOW: 2600 }[token];
    },
    suppressRuntimeContext() {
      sp.sessionSuppressed = true;
      return () => { sp.sessionSuppressed = false; };
    },
  };
  const ownerSessionId = "owner-1";
  const child = { id: "child-1", session: { id: "child-1", header: { id: "child-1", origin: "subagent", parentSession: ownerSessionId } } };
  const outsider = { id: "outsider-1", session: { id: "outsider-1", header: { id: "outsider-1", origin: "subagent", parentSession: "someone-else" } } };
  const owner = {
    id: ownerSessionId,
    session: {
      id: ownerSessionId, header: { id: ownerSessionId, cwd: "/tmp/ws-b0-owner" },
      seq: 1, eventAt: () => ({ type: "subagent/catalog", data: { childId: "child-1", name: "ro-writer", label: "ro-writer", path: "ro-writer" } }),
    },
    ctx: { tools, systemPrompt: sp, get(name) { return name === "tools" ? tools : name === "systemPrompt" ? sp : undefined; } },
  };
  const agents = { list: () => [owner, child, outsider], get: (id) => [owner, child, outsider].find((a) => a.id === id) || null };
  const subagents = {
    listDescendants: async (rootId) => (rootId === ownerSessionId
      ? [{ kind: "child", id: "idle-desc-1", name: "idle-checker", path: "ro/idle-checker", label: "idle-checker", parentId: ownerSessionId, depth: 1 }]
      : []),
  };
  const ctx = { get: (name) => (name === "agents" ? agents : name === "subagents" ? subagents : null) };
  return { owner, tools, sp, ctx, ownerSessionId };
}

test("G1/G2：Owner allow 含 skill/job_*/schedule_*/本插件 plugin_manager，裁掉 goal 等治理旁路", () => {
  const { owner, tools, sp, ctx, ownerSessionId } = makeWorld();
  const receipt = applyManagedWhitelistSync({ ctx, agent: owner, sessionId: ownerSessionId, profileKey: "projectOwner", strict: false });
  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  const visible = new Set(tools.getAll().map((item) => item.name));
  for (const name of ["skill", "job_output", "job_kill", "job_list", "todo_write", "read_image", "list_agents", "send_message", "cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send", "subagent", "session_send"]) {
    assert.equal(visible.has(name), true, `Owner 应可见 ${name}`);
  }
  for (const name of ["workflow", "get_goal", "create_goal", "update_goal", "ask_user_question", "workspace_open"]) {
    assert.equal(visible.has(name), false, `Owner 不应可见 ${name}`);
    assert.equal(tools.get(name), undefined, `${name} 被 enforce 移除`);
  }
  // 恢复进 allow 的工具不在隐藏探针集合内（verifiedAbsent 只含真正被裁的工具）
  assert.equal(receipt.verifiedAbsent.includes("skill"), false);
  assert.equal(receipt.verifiedAbsent.includes("send_message"), false);
  assert.equal(receipt.verifiedAbsent.includes("list_agents"), false);
  assert.equal(receipt.verifiedAbsent.includes("plugin_manager"), false, "本插件窄 plugin_manager 在 allow 内");
  assert.equal(receipt.verifiedAbsent.includes("workflow"), false, "退役 workflow 不再列入隐藏探针");

  // 窄 schema：Owner 6 动作，taskId/evidence/kind/text 文案只描述 Owner 动作，status 参数保留
  const narrowed = tools.get("cluster_task");
  assert.deepEqual(narrowed.parameters.properties.action.enum, ["plan", "start", "list", "view", "report", "stop", "resume"]);
  assert.doesNotMatch(narrowed.parameters.properties.action.description, /next|complete/);
  assert.match(narrowed.parameters.properties.taskId.description, /view\/stop/);
  assert.match(narrowed.parameters.properties.evidence.description, /report/);
  assert.match(narrowed.parameters.properties.kind.description, /report/);
  assert.match(narrowed.parameters.properties.text.description, /report/);
  assert.equal("status" in narrowed.parameters.properties, true, "list 的 status 过滤参数保留在 Owner 窄 schema");

  // send_message 完整定义覆盖 description
  assert.equal(tools.get("send_message").description, OWNER_SEND_DESCRIPTION);

  // G2 提示段遮蔽（agent 作用域同名空段），receipt 记录段名；释放后清掉
  assert.ok(receipt.shadowedPromptSections.includes("tool:goal"));
  assert.equal(receipt.shadowedPromptSections.includes("tool:workflow"), false, "DSH 0.4 下工具已退役，不再遮蔽旧提示段");
  assert.equal(sp.sections.get("tool:goal")?.text, "");
  assert.equal(sp.sections.get("tool:goal")?.order, 2400);

  // 受控 send_message guard：只允许本人原生子代理/后代；外部/自己/缺目标一律 fail-closed
  // 桌面 0.3.x 真实参数 agent（name/path）与兼容 agent_id（sessionId）均放行本人子代理
  assert.equal(tools.checkGuard({ name: "send_message", arguments: { agent: "child-1" } }), undefined);
  assert.equal(tools.checkGuard({ name: "send_message", arguments: { agent: "ro-writer" } }), undefined, "catalog 同步缓存的 name 立即放行");
  assert.equal(tools.checkGuard({ name: "send_message", arguments: { agent_id: "child-1" } }), undefined);
  assert.ok(tools.checkGuard({ name: "send_message", arguments: { agent: "lead" } }), "owner 别名/非本人 id 不随意放行（lead 若非自身后代缓存则拒）");
  const outside = tools.checkGuard({ name: "send_message", arguments: { agent_id: "outsider-1" } });
  assert.ok(outside);
  assert.match(outside.reason, /Owner 的 send_message 仅用于给本人派出的原生子代理发消息/);
  assert.equal(outside.info.code, "OWNER_SEND_TARGET_DENIED");
  assert.ok(tools.checkGuard({ name: "send_message", arguments: { agent_id: "owner-1" } }));
  assert.ok(tools.checkGuard({ name: "send_message", arguments: {} }));
  assert.equal(tools.checkGuard({ name: "bash", arguments: {} }), undefined, "guard 只拦 send_message");

  const statsBefore = tools._stats();
  releaseManagedWhitelistForAgent(owner);
  assert.equal(sp.sections.has("tool:goal"), false, "释放后遮蔽段撤销");
  assert.equal(sp.sections.has("tool:workflow"), false);
  assert.equal(tools._stats().guards, statsBefore.guards - 2, "释放后 send_message 与窄 plugin_manager 两个 guard 一起撤掉");

  // 重复 apply（同画像）不叠 guard/不重装
  applyManagedWhitelistSync({ ctx, agent: owner, sessionId: ownerSessionId, profileKey: "projectOwner", strict: false });
  const once = tools._stats();
  const again = applyManagedWhitelistSync({ ctx, agent: owner, sessionId: ownerSessionId, profileKey: "projectOwner", strict: false });
  const twice = tools._stats();
  assert.equal(again.changed, false);
  assert.equal(twice.guards, once.guards);
  assert.equal(twice.restrictCalls, once.restrictCalls);
  assert.equal(twice.registerCalls, once.registerCalls);
  releaseManagedWhitelistForAgent(owner);
});

test("G2 子代理目标预解析缓存：异步 listDescendants 的已结束/非 live 后代仍允许 send_message，外人仍拒绝", async () => {
  const { owner, tools, ctx, ownerSessionId } = makeWorld();
  const receipt = applyManagedWhitelistSync({ ctx, agent: owner, sessionId: ownerSessionId, profileKey: "projectOwner", strict: false });
  assert.equal(receipt.ok, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(tools.checkGuard({ name: "send_message", arguments: { agent_id: "idle-desc-1" } }), undefined, "异步目录预解析的后代目标放行");
  assert.equal(tools.checkGuard({ name: "send_message", arguments: { agent: "ro/idle-checker" } }), undefined, "listDescendants 返回的 path 名字放行");
  assert.equal(tools.checkGuard({ name: "send_message", arguments: { agent: "idle-checker" } }), undefined, "listDescendants 返回的 label 名字放行");
  assert.ok(tools.checkGuard({ name: "send_message", arguments: { agent: "outside-name" } }), "非本人目录的名字仍拒绝");
  const denied = tools.checkGuard({ name: "send_message", arguments: { agent_id: "not-my-child" } });
  assert.ok(denied);
  assert.equal(denied.info.code, "OWNER_SEND_TARGET_DENIED");
  releaseManagedWhitelistForAgent(owner);
});

test("G1 规格：specForRoleProfile(projectOwner) 带 send guard/提示遮蔽/描述覆盖标记", () => {
  const spec = specForRoleProfile("projectOwner");
  assert.equal(spec.ownerSendGuard, true);
  assert.equal(spec.ownerSendDesc, true);
  assert.equal(spec.shadowPromptSections.length, 1);
  assert.equal(spec.allow.includes("skill"), true);
  assert.equal(spec.allow.includes("send_message"), true);
  assert.equal(spec.allow.includes("plugin_manager"), true);
});
