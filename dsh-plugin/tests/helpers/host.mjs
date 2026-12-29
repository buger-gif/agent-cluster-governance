/**
 * host.mjs — runner 测试用的假 DSH 宿主（测试专用，不联网、不真等待）。
 *
 * 覆盖 runner 依赖的服务：sessionController / permissionPresets / sandbox /
 * subagents / approval / agents / tools，以及 session/event 事件总线。
 *
 * 用法：
 *   const host = createHost({ enforcement: "partial" });
 *   const runner = new NodeRunner(host.ctx, { clock, config: {...} });
 *   runner.start();
 *   const outcome = await runner.execute({ campaign, node });
 *   host.calls.setPreset; host.emit(sessionId, event);
 *
 * 语义（冻结）：
 * - create() 返回递增 sessionId（s1、s2…），并登记 preset=null。
 * - queue prompt 默认同步发 assistant/message + turn/end，让 runner 的 tracker 立即完成；
 *   holdTurn=true 时不发事件，用于 timeout/abort/dispose 测试。
 * - steer prompt 不触发会话事件；steerError 时抛错。
 * - sandbox.describe() 默认 {runner:"test-sandbox", enforcement:"full"}；
 *   describe=false 时省略方法，enforcement 可设为 partial/unknown。
 * - permissionPresets 默认 setPreset({sessionId,preset}) + resolve + current；
 *   presetWriter="set" 时改用 set(sessionId,preset)；presetWriter=null 时无写入口。
 * - subagents.startActivation() 默认微任务后返回 completed 结果；
 *   subagentHoldResult=true 时 result 悬挂，交给 dispose/timeout 收尾。
 * - sessionController.state/wait 默认读会话表；state=null / stateMissing=true 模拟已冷会话，
 *   waitResult 可注入静止回执；cancel 会把会话尾巴清零（模拟“只中断回合”后的宿主副作用）。
 * - workspaceRegistry 按 DSH 0.4 契约：实体带 defaultEnvironmentId、无 .path；list/get 同步，
 *   主目录经 environments.mainDirectory() 读取；resolveByPath/create/delete/archiveSession。
 *   archiveSession 默认把会话标记 archived。
 */

import path from "node:path";

export const DEFAULT_OUTPUT = '{"status":"completed","summary":"ok","pass":true}';

export function createHost(options = {}) {
  const settings = {
    enforcement: "full",
    describe: true,
    describeError: null,
    presetWriter: "set",
    presetWriterAvailable: true,
    presetResolve: "read-only",
    presetResolveError: false,
    presetWriteError: null,
    setPresetApplies: true,
    current: true,
    currentPreset: "read-only",
    currentError: null,
    sessionCreateError: null,
    sessionPromptError: null,
    selectModelError: null,
    steerError: null,
    steerResponse: { accepted: true, queued: false },
    resolveAgentError: null,
    outputText: DEFAULT_OUTPUT,
    usage: { inputTokens: 11, outputTokens: 7, cached_tokens: 2 },
    actualModelSource: { provider: "observed-provider", model: "observed-model" },
    endReason: { kind: "completed" },
    holdTurn: false,
    state: undefined,
    stateError: null,
    stateMissing: false,
    wait: null,
    waitResult: undefined,
    waitError: null,
    interruptError: null,
    archiveSession: true,
    archiveError: null,
    workspaceRegistry: true,
    workspaceRoot: "/tmp",
    workspaces: null,
    workspaceCreateError: null,
    workspaceDeleteError: null,
    subagents: false,
    subagentHoldResult: false,
    subagentHonorChildId: false,
    subagentProviderContinuable: true,
    subagentStartError: null,
    subagentText: DEFAULT_OUTPUT,
    subagentResult: null,
    parentAgent: { id: "parent-1" },
    // 按会话 id 精确返回父 agent（用于验证 owner.sessionId 与 agent.id 分离时的解析）；
    // 命中该映射时即使 parentAgent 为 null 也按映射结果返回。
    parentAgentBySession: null,
    tools: true,
    // 真实 DSH：runner 的 ctx 与 ctx.root 都能收到同一 session/event（用于双订阅去重回归）。
    rootDistinct: false,
    // W44：节点 agent 作用域上的 tools 服务（restrict/get）。false 时不提供 → 裁剪应 fail-closed。
    nodeSurface: true,
    // 模拟「restrict 调用成功但实际没生效」：get 仍能解析到被拒工具，用于验证回读复核。
    toolRestrictNoop: false,
    ...options,
  };

  const calls = {
    create: [],
    prompt: [],
    steer: [],
    cancel: [],
    selectModel: [],
    setPreset: [],
    set: [],
    describe: [],
    activate: [],
    dispose: [],
    approvalPolicy: [],
    toolRestrict: [],
    guard: [],
    state: [],
    wait: [],
    current: [],
    interrupt: [],
    archiveSession: [],
    workspaceList: [],
    workspaceGet: [],
    workspaceResolveByPath: [],
    workspaceCreate: [],
    workspaceDelete: [],
    list: [],
  };
  const sessions = new Map();
  const titleRecords = new Map();
  const listeners = new Set();
  const services = new Map();
  let sessionSeq = 0;
  let eventSeq = 0;

  const emit = (sessionId, event) => {
    for (const listener of [...listeners]) listener({ id: sessionId }, event);
  };

  // 真实宿主 session/event 的第一个参数是 Session 对象（带 header.parentSession）；
  // 需要验证 header/catalog 归属的测试用该入口，旧 emit 保持 {id} 形状兼容。
  const emitSession = (session, event) => {
    for (const listener of [...listeners]) listener(session, event);
  };

  const emitTurn = (sessionId) => {
    const text = typeof settings.outputText === "function" ? settings.outputText(sessionId) : settings.outputText;
    const message = { content: [{ type: "text", text: String(text ?? "") }] };
    if (settings.actualModelSource) {
      message.source = { kind: "model", ...settings.actualModelSource };
    }
    emit(sessionId, {
      type: "assistant/message",
      seq: ++eventSeq,
      data: { message, usage: settings.usage },
    });
    emit(sessionId, {
      type: "turn/end",
      seq: ++eventSeq,
      data: { reason: settings.endReason },
    });
    // 真实宿主：turn/end 之后该回合收尾，没有后续排队/运行输入时会话回到 idle。
    // 假宿主此前一直保留 running=true（仅 holdTurn 测试需要在 turn 前保持运行），
    // 会让“回合结束后复核会话状态”的 W68 收口逻辑永远等不到下一回合。
    const session = sessions.get(sessionId);
    if (session) {
      session.running = false;
      session.queue = 0;
      session.pendingInput = 0;
    }
  };

  const sessionController = {
    async create(request) {
      calls.create.push(request);
      if (settings.sessionCreateError) throw new Error(settings.sessionCreateError);
      const sessionId = `s${++sessionSeq}`;
      let cwd = typeof request?.cwd === "string" && request.cwd ? request.cwd : null;
      if (!cwd && request?.workspaceId) {
        try {
          const registry = services.get("workspaceRegistry");
          const ws = registry && typeof registry.get === "function" ? registry.get(request.workspaceId) : null;
          if (ws && registry.environments && typeof registry.environments.mainDirectory === "function") {
            cwd = registry.environments.mainDirectory(ws.defaultEnvironmentId);
          }
        } catch {
          cwd = null;
        }
      }
      if (!cwd) cwd = "/tmp/agent-cluster-test-ws";
      sessions.set(sessionId, {
        id: sessionId,
        preset: null,
        running: false,
        queue: 0,
        pendingInput: 0,
        archived: false,
        header: { cwd },
        ...(request?.workspaceId ? { workspaceId: request.workspaceId } : {}),
      });
      return { sessionId };
    },
    async list(request, signal) {
      calls.list.push({ request: request || null, hasSignal: Boolean(signal) });
      const items = [];
      for (const session of sessions.values()) {
        const title = titleRecords.get(session.id)?.title;
        items.push({
          sessionId: session.id,
          running: session.running === true,
          agentAvailable: true,
          blank: false,
          updatedAt: 1790000000000,
          ...(session.header?.cwd ? { cwd: session.header.cwd } : {}),
          ...(session.header?.parentSession ? { parentSessionId: session.header.parentSession } : {}),
          ...(title ? { projections: { values: { title } } } : {}),
        });
      }
      return { items };
    },
    async prompt(request, signal) {
      calls.prompt.push({ ...request, hasSignal: Boolean(signal) });
      if (request.mode === "steer") {
        calls.steer.push(request);
        if (settings.steerError) throw new Error(settings.steerError);
        return settings.steerResponse;
      }
      if (settings.sessionPromptError) throw new Error(settings.sessionPromptError);
      if (!settings.holdTurn) emitTurn(request.sessionId);
      const session = sessions.get(request.sessionId);
      if (session) {
        session.running = settings.holdTurn === true;
        session.queue = 0;
        session.pendingInput = 0;
      }
      return { accepted: true };
    },
    async cancel(request) {
      calls.cancel.push(request?.sessionId || request);
      const session = sessions.get(request?.sessionId);
      if (session) {
        session.running = false;
        session.queue = 0;
        session.pendingInput = 0;
      }
      return { accepted: true };
    },
    async state(request, signal) {
      // 宿主真实签名是 state({sessionId}, signal)；兼容旧测试的裸字符串调用。
      const sessionId = typeof request === "string" ? request : request?.sessionId;
      calls.state.push(sessionId);
      if (signal?.aborted) throw signal.reason || new Error("aborted");
      if (settings.stateError) throw new Error(settings.stateError);
      if (typeof settings.state === "function") return settings.state(sessionId);
      if (settings.state !== undefined) return settings.state;
      if (settings.stateMissing) {
        const error = new Error(`session not found: ${sessionId}`);
        error.code = "session/not-found";
        throw error;
      }
      const session = sessions.get(sessionId);
      if (!session) {
        const error = new Error(`session not found: ${sessionId}`);
        error.code = "session/not-found";
        throw error;
      }
      return {
        sessionId,
        running: session.running === true,
        queue: session.queue || 0,
        pendingInput: session.pendingInput || 0,
        archived: session.archived === true,
      };
    },
    async wait(request, options) {
      const sessionId = typeof request === "string" ? request : request?.sessionId;
      // runner 走单对象调用（{sessionId,timeoutMs}），旧宿主走双参；两种都记下来。
      calls.wait.push({ sessionId, timeoutMs: request?.timeoutMs, options: options || null });
      if (settings.waitError) throw new Error(settings.waitError);
      if (typeof settings.wait === "function") return settings.wait(sessionId);
      if (settings.wait !== null) return settings.wait;
      if (settings.waitResult !== undefined) return settings.waitResult;
      return { ok: true, idle: true };
    },
    async selectModel(request) {
      calls.selectModel.push(request);
      if (settings.selectModelError) throw new Error(settings.selectModelError);
      return { selected: { provider: request.provider, model: request.model } };
    },
    async resolveAgent(sessionId) {
      if (settings.resolveAgentError) {
        return { error: { code: "session/not-found", message: String(settings.resolveAgentError) } };
      }
      return { agent: settings.nodeSurface === false ? { id: sessionId } : makeAgent(sessionId) };
    },
  };
  services.set("sessionController", sessionController);
  services.set("sessions", {
    get(id) {
      return sessions.get(id) || null;
    },
    list() {
      return [...sessions.values()];
    },
  });
  services.set("sessionTitle", {
    get(session) {
      const snapshot = titleRecords.get(session?.id);
      return snapshot ? { ...snapshot, source: snapshot.source ? { ...snapshot.source } : snapshot.source } : null;
    },
    rename(session, title) {
      if (!session || sessions.get(session?.id) !== session) {
        throw new Error("sessionTitle.rename requires the live Session object from sessions.get");
      }
      const previous = titleRecords.get(session.id);
      const snapshot = {
        title: String(title),
        eventSeq: (previous?.eventSeq || 0) + 1,
        updatedAt: "2026-12-21T00:00:00.000Z",
        source: { kind: "user" },
      };
      titleRecords.set(session.id, snapshot);
      return { ...snapshot, source: { ...snapshot.source } };
    },
  });

  const permissionPresets = {};
  if (settings.presetResolve !== false) {
    permissionPresets.resolve = (name) => {
      if (settings.presetResolveError) throw new Error("preset resolve failed");
      if (settings.presetResolve === "workspace-write") return { sandbox: "workspace-write", approval: "never" };
      if (name !== "read-only") throw new Error(`unknown preset: ${name}`);
      return { sandbox: "read-only", approval: "never" };
    };
  }
  const recordPreset = (sessionId, preset) => {
    if (settings.presetWriteError) throw new Error(settings.presetWriteError);
    if (settings.setPresetApplies) {
      if (!sessions.has(sessionId)) {
        sessions.set(sessionId, { id: sessionId, preset: null, running: false, queue: 0, pendingInput: 0, archived: false });
      }
      sessions.get(sessionId).preset = preset;
    }
  };
  if (settings.presetWriter === "setPreset") {
    permissionPresets.setPreset = async ({ sessionId, preset }) => {
      calls.setPreset.push({ sessionId, preset });
      recordPreset(sessionId, preset);
      return { accepted: true };
    };
  } else if (settings.presetWriter === "set") {
    permissionPresets.set = async (sessionId, preset) => {
      calls.set.push({ sessionId, preset });
      recordPreset(sessionId, preset);
      return { accepted: true };
    };
  }
  if (settings.current) {
    permissionPresets.current = (session) => {
      if (settings.currentError) throw new Error(settings.currentError);
      const id = typeof session === "string" ? session : session?.id;
      return sessions.get(id)?.preset ?? settings.currentPreset;
    };
  }
  services.set("permissionPresets", permissionPresets);

  if (settings.describe !== false) {
    services.set("sandbox", {
      async describe(signal) {
        calls.describe.push(Boolean(signal));
        if (settings.describeError) throw new Error(settings.describeError);
        return { runner: "test-sandbox", enforcement: settings.enforcement };
      },
    });
  }

  services.set("approval", {
    setPolicy(agent, policy) {
      calls.approvalPolicy.push({ agent, policy });
    },
  });
  // W44：每个节点会话一份作用域工具表。restrict({deny}) 记下来并把工具名加入该作用域的
  // 拒绝集；get(name, agent) 对被拒工具返回 undefined（toolRestrictNoop 时模拟裁剪未生效）。
  const scopedToolsById = new Map();
  const toolsForAgent = (id) => {
    if (!scopedToolsById.has(id)) {
      const layers = []; // { deny:Set, allow:Set|null } 模拟真实 dsh-tools 多层 restrict 交集 + 可释放 disposer
      const own = new Map();
      const guards = new Set();
      scopedToolsById.set(id, {
        restrict(filter) {
          const names = [...(filter?.deny || [])].map(String);
          const allow = filter?.allow ? [...filter.allow].map(String) : null;
          calls.toolRestrict.push({ agentId: id, deny: names, allow, filter });
          const layer = { deny: new Set(names), allow: allow ? new Set(allow) : null };
          if (!settings.toolRestrictNoop) layers.push(layer);
          let active = true;
          return () => {
            if (!active) return;
            active = false;
            const idx = layers.indexOf(layer);
            if (idx >= 0) layers.splice(idx, 1);
          };
        },
        register(def) {
          own.set(def.name, def);
          return () => { if (own.get(def.name) === def) own.delete(def.name); };
        },
        guard(fn) {
          guards.add(fn);
          return () => guards.delete(fn);
        },
        checkGuards(exec) {
          for (const fn of guards) {
            const verdict = fn(exec);
            if (verdict) return verdict;
          }
          return undefined;
        },
        get(name) {
          if (own.has(name)) return own.get(name);
          for (const layer of layers) {
            if (layer.deny.has(name)) return undefined;
            if (layer.allow && !layer.allow.has(name)) return undefined;
          }
          return { name };
        },
        getAll() {
          return [...own.values()];
        },
        deniedNames: () => {
          const out = [];
          for (const layer of layers) for (const name of layer.deny) if (!out.includes(name)) out.push(name);
          return out;
        },
      });
    }
    return scopedToolsById.get(id);
  };
  const makeAgent = (id) => {
    const scopedTools = toolsForAgent(id);
    return { id, ctx: { tools: scopedTools, get: (name) => (name === "tools" ? scopedTools : undefined) } };
  };
  services.set("agents", {
    get(id) {
      const bySession = settings.parentAgentBySession;
      if (bySession && typeof bySession === "object" && Object.prototype.hasOwnProperty.call(bySession, id)) {
        const found = bySession[id];
        return found ? { ...found, id: found.id || id, ctx: makeAgent(found.id || id).ctx } : null;
      }
      if (!settings.parentAgent) return null;
      const agentId = settings.parentAgent.id || id;
      return settings.nodeSurface === false
        ? { ...settings.parentAgent, id: agentId }
        : { ...settings.parentAgent, id: agentId, ctx: makeAgent(agentId).ctx };
    },
  });
  services.set("llm", {
    listProviders: () => [],
    listModels: () => [],
    resolveModelInfo: () => null,
  });
  if (settings.tools) {
    services.set("tools", {
      guard(guard) {
        calls.guard.push(guard);
        return () => {};
      },
    });
  }

  if (settings.subagents) {
    services.set("subagents", {
      getProvider(name) {
        return { name, continuable: settings.subagentProviderContinuable === true };
      },
      ...(settings.subagentsDescendants !== undefined
        ? { async listDescendants() { return settings.subagentsDescendants; } }
        : {}),
      async startActivation(spec) {
        calls.activate.push(spec);
        if (settings.subagentStartError) throw new Error(settings.subagentStartError);
        const childId = settings.subagentHonorChildId && spec.childId
          ? String(spec.childId)
          : `child-${calls.activate.length}`;
        sessions.set(childId, { id: childId, preset: null, running: true, queue: 0, pendingInput: 0, archived: false });
        let resolveResult;
        const result = new Promise((resolve) => {
          resolveResult = resolve;
        });
        if (!settings.subagentHoldResult) {
          queueMicrotask(() => {
            const text =
              typeof settings.subagentText === "function" ? settings.subagentText(childId) : settings.subagentText;
            resolveResult(
              settings.subagentResult || {
                output: [{ type: "text", text: String(text ?? "") }],
                stopReason: "completed",
              },
            );
          });
        }
        return {
          childId,
          name: "fake-child",
          messageId: `msg-${childId}`,
          result,
          async dispose() {
            calls.dispose.push(childId);
          },
        };
      },
      async interrupt(sessionId) {
        calls.interrupt.push(sessionId);
        if (settings.interruptError) throw new Error(settings.interruptError);
        if (typeof settings.subagentsInterrupt === "function") settings.subagentsInterrupt(sessionId);
        const session = sessions.get(sessionId);
        if (session) {
          session.running = false;
          session.queue = 0;
          session.pendingInput = 0;
        }
        return { accepted: true };
      },
    });
  }

  if (settings.workspaceRegistry !== false) {
    const rootPath = path.resolve(settings.workspaceRoot);
    const records = new Map();
    const envDirs = new Map();
    let workspaceSeq = 0;
    const entityOf = (record) => ({
      id: record.id,
      defaultEnvironmentId: record.defaultEnvironmentId,
      title: record.title,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      sessionIds: [...(record.sessionIds || [])],
    });
    const register = (item) => {
      const id = String(item.id);
      const environmentId = `env-${id}`;
      const directory = path.resolve(String(item.path ?? item.directory ?? ""));
      envDirs.set(environmentId, directory);
      records.set(id, {
        id,
        defaultEnvironmentId: environmentId,
        title: item.title || path.basename(directory) || id,
        createdAt: "2026-12-21T00:00:00.000Z",
        updatedAt: "2026-12-21T00:00:00.000Z",
        sessionIds: [],
      });
      return records.get(id);
    };
    const seed =
      Array.isArray(settings.workspaces) && settings.workspaces.length > 0
        ? settings.workspaces
        : [{ id: "ws-root", path: "/tmp/agent-cluster-test-ws" }];
    for (const item of seed) register(item);
    services.set("workspaceRegistry", {
      environments: {
        mainDirectory(environmentId) {
          if (!envDirs.has(environmentId)) throw new Error(`environment unknown: ${environmentId}`);
          return envDirs.get(environmentId);
        },
        get(environmentId) {
          return envDirs.has(environmentId) ? { id: environmentId, resources: [] } : undefined;
        },
        require(environmentId) {
          if (!envDirs.has(environmentId)) throw new Error(`environment unknown: ${environmentId}`);
          return { id: environmentId, resources: [] };
        },
      },
      list() {
        calls.workspaceList.push({});
        return [...records.values()].map(entityOf);
      },
      get(id) {
        calls.workspaceGet.push(id);
        const item = records.get(id);
        return item ? entityOf(item) : undefined;
      },
      async resolveByPath(target) {
        calls.workspaceResolveByPath.push(target);
        const resolved = path.resolve(String(target || ""));
        for (const item of records.values()) {
          if (envDirs.get(item.defaultEnvironmentId) === resolved) return entityOf(item);
        }
        return undefined;
      },
      async create(pathArg, title) {
        const requestedPath = typeof pathArg === "string" ? pathArg : pathArg?.path;
        calls.workspaceCreate.push({ path: requestedPath, title });
        if (settings.workspaceCreateError) throw new Error(settings.workspaceCreateError);
        const created = path.resolve(String(requestedPath || ""));
        const relative = path.relative(rootPath, created);
        if (!requestedPath || !path.isAbsolute(created) || (relative !== "" && (relative.startsWith("..") || path.isAbsolute(relative)))) {
          const error = new Error(`workspace path is outside root: ${requestedPath}`);
          error.code = "workspace/path-outside-root";
          throw error;
        }
        const id = `ws-${++workspaceSeq}`;
        register({ id, path: created, title });
        return entityOf(records.get(id));
      },
      async delete(id) {
        calls.workspaceDelete.push(id);
        if (settings.workspaceDeleteError) throw new Error(settings.workspaceDeleteError);
        return records.delete(id);
      },
      async archiveSession(sessionId, options) {
        calls.archiveSession.push({ sessionId, options: options || null });
        if (settings.archiveError) throw new Error(settings.archiveError);
        if (settings.archiveSession === false) {
          const error = new Error("workspaceRegistry.archiveSession unavailable");
          error.code = "archive/unavailable";
          throw error;
        }
        const session = sessions.get(sessionId);
        if (session) {
          session.running = false;
          session.queue = 0;
          session.pendingInput = 0;
          session.archived = true;
        }
        return { ok: true };
      },
    });
  }

  const ctx = {
    get(name) {
      return services.get(name);
    },
    on(type, listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  ctx.root = ctx;
  if (settings.rootDistinct) {
    ctx.root = {
      get: (name) => ctx.get(name),
      on: (type, listener) => ctx.on(type, listener),
    };
  }

  return {
    ctx,
    services,
    calls,
    settings,
    sessions,
    titleRecords,
    emit,
    emitSession,
    emitTurn,
    listenerCount: () => listeners.size,
  };
}

/** 等一个异步条件成立（用 setImmediate 轮询，不依赖真实 timer 时长）。 */
export async function until(check, { tries = 500, label = "condition" } = {}) {
  for (let index = 0; index < tries; index += 1) {
    if (await check()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`timeout waiting for ${label}`);
}

export function makeCampaign(overrides = {}) {
  const base = {
    id: "campaign-1",
    stage: "S2",
    status: "running",
    objective: "test campaign",
    taskSpec: { writeMode: "partitioned", units: 1, independentUnits: 1, risk: "r1" },
    policy: { timeoutMs: 60_000, nodeMode: "session", allowCreateWorkspace: false },
    owner: { sessionId: "owner-1" },
    workspace: { path: "/tmp/agent-cluster-test-ws" },
    executionRevision: "er_0123456789abcdef",
  };
  if (overrides.taskSpec) {
    base.taskSpec = { ...base.taskSpec, ...overrides.taskSpec };
    delete overrides.taskSpec;
  }
  if (overrides.policy) {
    base.policy = { ...base.policy, ...overrides.policy };
    delete overrides.policy;
  }
  return { ...base, ...overrides };
}

export function makeNode(overrides = {}) {
  return {
    id: "node-1",
    kind: "unit",
    attempts: 1,
    writeMode: "partitioned",
    prompt: "do the thing",
    model: { provider: "req-provider", model: "req-model" },
    ...overrides,
  };
}

export function makeEnvelope(overrides = {}) {
  return {
    schemaVersion: 1,
    campaignId: "campaign-1",
    nodeId: "node-1",
    attemptId: "a0001",
    executionRevision: "er_0123456789abcdef",
    status: "completed",
    summary: "done",
    startedAt: "2026-12-14T00:00:00.000Z",
    endedAt: "2026-12-14T00:00:01.000Z",
    artifacts: [],
    ...overrides,
  };
}

export function envelopeText(envelope) {
  return `结论如下\n\`\`\`json\n${JSON.stringify(envelope, null, 2)}\n\`\`\``;
}

export const HASH_A = "a".repeat(64);
export const HASH_B = "b".repeat(64);
