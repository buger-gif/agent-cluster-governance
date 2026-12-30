/**
 * prompt-export-host.mjs — 导出脚本/回归测试用的最小 DSH 宿主夹具。
 * 只提供 sessionController/permissionPresets/agents/tools 与事件总线，用于让真实 NodeRunner
 * 走一遍 engine.decompose 的 session 路径并捕获生产代码注册的 prompt.context；
 * 不生成任何提示词文本（文本全部来自生产模块的 context spec）。
 */
const HOST_TOOLS = [
  "bash", "read", "glob", "grep", "write", "edit", "apply_patch", "read_image",
  "subagent", "subagent_fork", "send_message", "list_agents", "workflow", "plugin_manager",
  "cluster_task", "cluster_team", "cluster_user_action", "cluster_peers", "cluster_peer_send",
  "session_send", "session_list", "get_goal", "create_goal", "update_goal",
  "schedule_create", "schedule_edit", "schedule_list", "schedule_view", "ask_user_question",
  "present", "workspace_open", "skill", "im_watch", "todo_write",
];

function makePromptRecorder() {
  const contexts = new Map();
  const sections = new Map();
  return {
    contexts,
    sections,
    context(spec) {
      if (contexts.has(spec.name)) throw new Error(`duplicate context ${spec.name}`);
      contexts.set(spec.name, spec);
      return () => { if (contexts.get(spec.name) === spec) contexts.delete(spec.name); };
    },
    section(spec) {
      sections.set(spec.name, spec);
      return () => sections.delete(spec.name);
    },
    getContextOrder() { return 145; },
    getSectionOrder() { return 2400; },
    suppressRuntimeContext() { return () => {}; },
  };
}

function makeTools() {
  const own = new Map();
  const layers = [];
  const guards = [];
  const inherited = new Map(HOST_TOOLS.map((name) => [name, { name, description: name }]));
  return {
    restrict(filter) {
      const layer = { allow: filter?.allow ? new Set(filter.allow) : null, deny: new Set(filter?.deny || []) };
      layers.push(layer);
      return () => { const i = layers.indexOf(layer); if (i >= 0) layers.splice(i, 1); };
    },
    register(def) {
      own.set(def.name, def);
      return () => { if (own.get(def.name) === def) own.delete(def.name); };
    },
    guard(fn) {
      guards.push(fn);
      return () => { const i = guards.indexOf(fn); if (i >= 0) guards.splice(i, 1); };
    },
    checkGuards({ name }) {
      for (const fn of guards) {
        const verdict = fn({ name });
        if (verdict) return verdict;
      }
      return undefined;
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
      return [...new Set([...inherited.keys(), ...own.keys()])]
        .filter((name) => this.get(name) !== undefined)
        .map((name) => ({ name }));
    },
  };
}

/** 创建夹具；返回的 contexts(sessionId) 可在真实 runner 跑完后读取 prompt.context 注册。 */
export function createPromptCaptureHost({ outputText = "", cwd = "/tmp/ac-prompt-export-ws" } = {}) {
  const sessions = new Map();
  const contexts = new Map();
  const listeners = new Set();
  const services = new Map();
  let sessionSeq = 0;
  let eventSeq = 0;

  const emit = (sessionId, event) => {
    for (const listener of [...listeners]) listener({ id: sessionId }, event);
  };
  const recorderFor = (id) => {
    if (!contexts.has(id)) contexts.set(id, makePromptRecorder());
    return contexts.get(id);
  };
  const agentFor = (id) => {
    const meta = sessions.get(id);
    if (meta && !meta.session) meta.session = { id, preset: meta.preset || null };
    const session = meta?.session || { id, preset: null };
    const prompt = recorderFor(id);
    const tools = makeTools();
    const agentCtx = {
      tools,
      systemPrompt: prompt,
      get(name) {
        if (name === "tools") return tools;
        if (name === "systemPrompt") return prompt;
        return services.get(name) || null;
      },
    };
    return { id, session, ctx: agentCtx };
  };
  const sessionController = {
    async create(request) {
      const sessionId = `s${++sessionSeq}`;
      sessions.set(sessionId, {
        id: sessionId, preset: null, running: false, queue: 0, pendingInput: 0, archived: false,
        header: { cwd: typeof request?.cwd === "string" && request.cwd ? request.cwd : cwd },
      });
      return { sessionId };
    },
    async prompt(request, signal) {
      if (request.mode === "steer") return { accepted: true, queued: false };
      if (signal?.aborted) throw signal.reason || new Error("aborted");
      const session = sessions.get(request.sessionId);
      emit(request.sessionId, {
        type: "assistant/message", seq: ++eventSeq,
        data: { message: { content: [{ type: "text", text: String(outputText ?? "") }] }, usage: { inputTokens: 1, outputTokens: 1, cached_tokens: 0 } },
      });
      emit(request.sessionId, { type: "turn/end", seq: ++eventSeq, data: { reason: { kind: "completed" } } });
      if (session) { session.running = false; session.queue = 0; session.pendingInput = 0; }
      return { accepted: true };
    },
    async cancel(request) { return { accepted: true, sessionId: request?.sessionId || null }; },
    async state(request) {
      const sessionId = typeof request === "string" ? request : request?.sessionId;
      const session = sessions.get(sessionId);
      return { sessionId, running: session?.running === true, queue: session?.queue || 0, pendingInput: session?.pendingInput || 0, archived: session?.archived === true };
    },
    async wait() { return { ok: true, idle: true }; },
    async selectModel(request) { return { selected: { provider: request.provider, model: request.model } }; },
    async resolveAgent(sessionId) { return { agent: agentFor(sessionId) }; },
  };
  const permissionPresets = {
    resolve(name) { return { sandbox: name, approval: name === "workspace-write" ? "never" : "ask" }; },
    async set(session, preset) {
      if (!session || typeof session !== "object") throw new Error("permissionPresets.set requires session object");
      session.preset = preset;
      return { accepted: true };
    },
    async current(session) { return session.preset ?? null; },
  };
  services.set("sessionController", sessionController);
  services.set("agents", {
    get: agentFor,
    list: () => [...sessions.keys()].map(agentFor),
  });
  services.set("permissionPresets", permissionPresets);
  services.set("approval", { setPolicy() { return undefined; } });
  services.set("tools", { guard() { return () => {}; } });
  const ctx = {
    get(name) { return services.get(name) || null; },
    on(type, listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  ctx.root = ctx;
  return {
    ctx,
    sessions,
    contexts: (id) => contexts.get(id) || new Map(),
    sessionController,
    permissionPresets,
    calls: { create: [], prompt: [] },
  };
}
