/**
 * 公开工具保活（public tool keepalive）
 *
 * 背景：DSH 插件热重载（HMR）时，旧实例的 `ctx.effect` 清理会立刻注销 5 个公开工具
 * （cluster_task / cluster_team / cluster_user_action / cluster_peers / cluster_peer_send），而新实例稍后才
 * 重新注册。正在执行的模型步骤若在这段空窗里调用工具，就会报
 * `Error: unknown tool "cluster_task"`。
 *
 * 方案：把「工具真实注册」和「当前代的执行/渲染实现」解耦。
 * - 同一个宿主对象（`hostKey`）上只保存一份共享 `state`，真实工具只注册一次；
 * - 注册给宿主的代理工具不闭包捕获某一代的 Map，而是每次调用都读取
 *   `state.delegate`（可变对象）；每个 attach 代都用新 Map 原子替换 `state.delegate`；
 * - 旧实例清理时先进入宽限期，期间若新实例接管就取消注销；宽限期结束且无人接管，
 *   才调用真实 disposer 注销工具。再次 attach 会重新走真实注册。
 *
 * 不同 `hostKey` 对象彼此完全独立，互不串扰。
 *
 * 本模块是纯 Node ESM，无第三方依赖，也不依赖 DSH/Cordis 运行时。
 */

/**
 * 挂在 `hostKey` 上的共享状态键。使用 `Symbol.for`，保证同一进程里即使模块被
 * 重新加载（不同模块实例）也能读到同一份状态。
 */
export const PUBLIC_TOOL_KEEPALIVE_STATE_KEY = Symbol.for("dsh-agent-cluster.publicToolKeepalive.v1");

/**
 * 每个 hostKey 的代数计数。真实注销会删除 hostKey 上的 state 记录，但代数在
 * 该 hostKey 的整个生命周期内保持单调递增，便于测试与排障区分前后几次 attach。
 * WeakMap 不持有 hostKey 的强引用，也不在 hostKey 上留下额外属性。
 */
const generationByHostKey = new WeakMap();

/** 工具在切换空窗内、找不到 delegate 时返回的稳定结构化失败。 */
function delegateUnavailableFailure() {
  return {
    ok: false,
    code: "TOOL_DELEGATE_UNAVAILABLE",
    status: 503,
    error: "工具正在切换实例，请稍后重试。",
  };
}

/** render 兜底：优先使用结果里的 text，否则把结果序列化为文本块。 */
function fallbackRender(value) {
  if (value && typeof value === "object" && typeof value.text === "string") {
    return [{ type: "text", text: value.text }];
  }
  let text;
  try {
    text = JSON.stringify(value ?? {});
  } catch {
    text = String(value);
  }
  return [{ type: "text", text }];
}

function emptyDelegate() {
  return { executeByName: new Map(), renderByName: new Map() };
}

/** 从一代工具定义构造 delegate（每次都是全新 Map，避免逐条修改旧 Map）。 */
function buildDelegate(definitions) {
  const executeByName = new Map();
  const renderByName = new Map();
  for (const definition of definitions) {
    if (!definition || typeof definition.name !== "string") continue;
    if (typeof definition.execute === "function") {
      executeByName.set(definition.name, definition.execute);
    }
    const render = definition.output?.render;
    if (typeof render === "function") {
      renderByName.set(definition.name, render);
    }
  }
  return { executeByName, renderByName };
}

function createState() {
  return {
    version: 1,
    generation: 0,
    activeToken: null,
    disposeTimer: null,
    registered: false,
    disposeFns: [],
    delegate: emptyDelegate(),
    // 内部字段：使旧 timer 回调失效的代数、待注销 timer 对应的清理函数、日志函数。
    disposePlan: 0,
    timerClear: null,
    logger: null,
  };
}

function log(logger, message) {
  if (typeof logger !== "function") return;
  try {
    logger(message);
  } catch {
    /* 日志失败不影响主流程 */
  }
}

function isHostKey(value) {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

function normalizeState(state) {
  if (!state || typeof state !== "object") return createState();
  if (!(state.delegate && state.delegate.executeByName instanceof Map)) {
    state.delegate = emptyDelegate();
  } else {
    if (!(state.delegate.executeByName instanceof Map)) state.delegate.executeByName = new Map();
    if (!(state.delegate.renderByName instanceof Map)) state.delegate.renderByName = new Map();
  }
  if (!Array.isArray(state.disposeFns)) state.disposeFns = [];
  if (typeof state.generation !== "number") state.generation = 0;
  if (typeof state.disposePlan !== "number") state.disposePlan = 0;
  if (typeof state.registered !== "boolean") state.registered = Boolean(state.disposeFns.length);
  return state;
}

/** 取消当前 pending 的注销 timer，并让此前安排的 timer 回调全部失效。 */
function cancelPendingTimer(state, fallbackClearTimer, logger) {
  state.disposePlan += 1;
  const handle = state.disposeTimer;
  state.disposeTimer = null;
  if (handle === null || handle === undefined) return;
  const clear = typeof state.timerClear === "function" ? state.timerClear : fallbackClearTimer;
  if (typeof clear !== "function") return;
  try {
    clear(handle);
  } catch (error) {
    log(logger, `[public-tool-keepalive] 取消注销定时器失败：${String(error?.message || error)}`);
  }
}

/**
 * 真实注销并彻底清理：每个 disposer 只调用一次，单个抛错不影响其他；
 * 之后标记未注册、删除 hostKey 上的记录、清空引用。
 */
function teardown(state, hostKey, logger) {
  state.disposePlan += 1;
  state.activeToken = null;
  if (state.disposeTimer !== null && state.disposeTimer !== undefined) {
    const handle = state.disposeTimer;
    state.disposeTimer = null;
    const clear = typeof state.timerClear === "function" ? state.timerClear : null;
    if (clear) {
      try {
        clear(handle);
      } catch (error) {
        log(logger, `[public-tool-keepalive] 取消注销定时器失败：${String(error?.message || error)}`);
      }
    }
  }
  // 先摘走数组，保证重入时每个 disposer 仍只调用一次。
  const disposers = state.disposeFns.slice();
  state.disposeFns = [];
  for (const dispose of disposers) {
    if (typeof dispose !== "function") continue;
    try {
      dispose();
    } catch (error) {
      log(logger, `[public-tool-keepalive] 工具注销失败（继续注销其余工具）：${String(error?.message || error)}`);
    }
  }
  state.registered = false;
  state.delegate = emptyDelegate();
  state.timerClear = null;
  state.activeToken = null;
  state.disposeTimer = null;
  if (hostKey[PUBLIC_TOOL_KEEPALIVE_STATE_KEY] === state) {
    delete hostKey[PUBLIC_TOOL_KEEPALIVE_STATE_KEY];
  }
  state.logger = null;
}

/**
 * 构造交给 `register` 的代理工具定义。代理只捕获共享 `state` 与工具名，
 * 每次 execute/render 都读取最新的 `state.delegate`，所以新实例接管后
 * 旧代理会自动转到新实现。
 */
function buildProxyDefinitions(definitions, state, fallbackFailure, fallbackRenderFn) {
  const proxies = [];
  for (const definition of definitions) {
    if (!definition || typeof definition.name !== "string") continue;
    const name = definition.name;
    const proxy = {
      ...definition,
      execute: (args, exec) => {
        const delegate = state.delegate;
        const fn = delegate?.executeByName?.get(name);
        return typeof fn === "function" ? fn(args, exec) : Promise.resolve(fallbackFailure());
      },
      output: definition.output
        ? {
            ...definition.output,
            render: (args, value) => {
              const delegate = state.delegate;
              const render = delegate?.renderByName?.get(name);
              return typeof render === "function" ? render(args, value) : fallbackRenderFn(value);
            },
          }
        : undefined,
    };
    proxies.push(proxy);
  }
  return proxies;
}

/**
 * 把工具实现挂到 `hostKey` 共享状态上，并在首次需要时真实注册。
 *
 * @param {object} options
 * @param {object|Function} options.hostKey 宿主共享对象（同一次插件生命周期内稳定）；不同对象状态完全隔离。
 * @param {() => Array<object>} options.createDefinitions 返回本代工具定义数组；每次 attach 调用一次。
 *   首次 attach 时其返回值用于构造代理并注册；后续 attach 只用于替换 `state.delegate`。
 * @param {(definition: object) => Function|undefined} options.register 宿主真实注册函数，
 *   例如 `(def) => toolCtx.tools.register(def)`；返回的真实注销函数会被收集。
 * @param {number} [options.graceMs=30000] 旧实例清理后到真实注销之间的宽限期。
 * @param {(fn: Function, ms: number) => any} [options.setTimer] 定时器工厂（可注入）。
 * @param {(handle: any) => void} [options.clearTimer] 定时器取消函数（可注入）。
 * @param {(message: string) => void} [options.logger] 日志回调（可注入）。
 * @returns {{ generation: number, dispose: () => void }} generation 为本次 attach 的代数；
 *   dispose 为幂等 cleanup，供调用方放进 `ctx.effect`。
 */
export function attachPublicToolKeepalive({
  hostKey,
  createDefinitions,
  register,
  graceMs = 30000,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (handle) => clearTimeout(handle),
  logger = () => {},
} = {}) {
  if (!isHostKey(hostKey)) throw new TypeError("attachPublicToolKeepalive: hostKey 必须是对象或函数");
  if (typeof createDefinitions !== "function") {
    throw new TypeError("attachPublicToolKeepalive: createDefinitions 必须是函数");
  }
  if (typeof register !== "function") throw new TypeError("attachPublicToolKeepalive: register 必须是函数");
  if (typeof setTimer !== "function") throw new TypeError("attachPublicToolKeepalive: setTimer 必须是函数");
  if (typeof clearTimer !== "function") throw new TypeError("attachPublicToolKeepalive: clearTimer 必须是函数");
  if (!Number.isFinite(graceMs) || graceMs < 0) {
    throw new TypeError("attachPublicToolKeepalive: graceMs 必须是非负有限数");
  }

  // 先构造本代 delegate；createDefinitions 抛错时不动已有 state / timer。
  const definitions = createDefinitions();
  if (!Array.isArray(definitions)) {
    throw new TypeError("attachPublicToolKeepalive: createDefinitions 必须返回工具定义数组");
  }
  const delegate = buildDelegate(definitions);

  let state = hostKey[PUBLIC_TOOL_KEEPALIVE_STATE_KEY];
  if (state && typeof state !== "object") state = null;
  const createdState = !state;
  if (!state) {
    state = createState();
    hostKey[PUBLIC_TOOL_KEEPALIVE_STATE_KEY] = state;
  } else {
    state = normalizeState(state);
  }
  state.logger = typeof logger === "function" ? logger : () => {};

  // 新实例/同实例再次 attach 接管：取消旧宽限期 timer，递增代数，原子替换 delegate。
  cancelPendingTimer(state, clearTimer, state.logger);
  state.generation = Math.max(state.generation, generationByHostKey.get(hostKey) ?? 0) + 1;
  generationByHostKey.set(hostKey, state.generation);
  const generation = state.generation;
  const token = generation;
  state.activeToken = token;
  state.delegate = delegate;

  // 仅在工具当前未真实注册时调用 register（首次 attach 或宽限期结束真正注销后的重新 attach）。
  if (!state.registered) {
    const proxies = buildProxyDefinitions(definitions, state, delegateUnavailableFailure, fallbackRender);
    const disposers = [];
    try {
      for (const proxy of proxies) {
        const dispose = register(proxy);
        if (typeof dispose === "function") {
          disposers.push(dispose);
        } else if (dispose && typeof dispose.dispose === "function") {
          disposers.push(() => dispose.dispose());
        }
      }
    } catch (error) {
      // 注册中途失败：撤销已注册部分，保持未注册状态，避免留下半套工具。
      for (const dispose of disposers) {
        try {
          dispose();
        } catch (rollbackError) {
          log(state.logger, `[public-tool-keepalive] 注册失败回滚注销出错：${String(rollbackError?.message || rollbackError)}`);
        }
      }
      state.disposeFns = [];
      state.registered = false;
      if (state.activeToken === token) state.activeToken = null;
      if (createdState && hostKey[PUBLIC_TOOL_KEEPALIVE_STATE_KEY] === state) {
        state.delegate = emptyDelegate();
        delete hostKey[PUBLIC_TOOL_KEEPALIVE_STATE_KEY];
      }
      throw error;
    }
    state.disposeFns = disposers;
    state.registered = true;
  }

  /**
   * 幂等 cleanup：仍是当前代时进入宽限期；代数已被新 attach 接管或被重复调用时为空操作。
   */
  function cleanup() {
    if (state.activeToken !== token) return;
    state.activeToken = null;
    cancelPendingTimer(state, clearTimer, state.logger);
    const plan = state.disposePlan;
    let timer;
    timer = setTimer(() => {
      // 只允许当前这一轮宽限期的 timer 生效；被取消/被新 timer 取代的旧回调一律忽略。
      if (state.disposePlan !== plan) return;
      if (state.activeToken !== null) return;
      state.disposeTimer = null;
      teardown(state, hostKey, state.logger);
    }, graceMs);
    state.disposeTimer = timer ?? null;
    state.timerClear = clearTimer;
    if (timer && typeof timer.unref === "function") {
      try {
        timer.unref();
      } catch {
        /* unref 失败不影响保活语义 */
      }
    }
  }

  return { generation, dispose: cleanup };
}

/**
 * 同步立即注销辅助（测试/显式卸载用）：取消 pending timer，立即执行真实注销与清理。
 * 幂等；`hostKey` 上没有记录时返回 false。
 *
 * @param {object|Function} hostKey 与 attach 时相同的宿主共享对象。
 * @returns {boolean} 本次是否真的清理了一个已存在的记录。
 */
export function flushPublicToolKeepaliveNow(hostKey) {
  if (!isHostKey(hostKey)) return false;
  const state = hostKey[PUBLIC_TOOL_KEEPALIVE_STATE_KEY];
  if (!state) return false;
  const logger = typeof state.logger === "function" ? state.logger : () => {};
  cancelPendingTimer(state, state.timerClear, logger);
  state.activeToken = null;
  teardown(state, hostKey, logger);
  return true;
}
