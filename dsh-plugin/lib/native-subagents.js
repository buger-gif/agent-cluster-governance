/**
 * native-subagents.js — W72：存活原生子代理自动归到派生它的 active primary 项目负责人名下（只在内存）。
 *
 * 边界（规格 0023）：
 * - 只读宿主当前内存里的原生子代理树（ctx.subagents.listDescendants）与根 subagent/start|end 事件；
 *   不写 campaign / ledger / state，不建 node/unit，不参与验收与容量分母，不伪造任何治理证据。
 * - 归属只按精确父子链：root = active primary 项目负责人的 sessionId；子代理及其后代留在同一棵树里。
 *   不按工作区、不按曾互发消息猜；无法证明链路的节点不展示。
 * - 已由插件治理的会话（campaign node / TeamRegistry 成员 / observedSubagents）及其整棵子树按
 *   managed 集合剔除，保证同一 agent 不会既算原生又算受管。
 * - resident（宿主驻留：activity === "running"）与 executing（ctx.agents.get(id).status === "running"，
 *   真正正在执行）严格分开；未知/不可用一律不报 0。
 * - join 前宿主里的状态不重放：靠 listDescendants 重放当前驻留项；之后用 start/end 实时增删，
 *   end 必须与当前 runId 匹配才移除（防冷恢复旧 end 误删新 run；runId 未知时只标脏等对账）。
 */

const DEFAULT_TTL_MS = 12_000;
const DEFAULT_LIST_TIMEOUT_MS = 5_000;
const MAX_NAME = 120;
const MAX_LABEL = 240;
const MAX_MODE = 40;
const MAX_PATH = 400;

function cleanText(value, max) {
  if (typeof value !== "string") return null;
  const text = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

function cleanId(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > 200 || /[\u0000-\u001f\u007f]/.test(text)) return null;
  return text;
}

/** 只接受逻辑路径（宿主拼接的代理名链）；本机绝对路径不进入投影。 */
function logicalPath(value) {
  const text = cleanText(value, MAX_PATH);
  if (!text) return null;
  if (/^([A-Za-z]:[\\/]|[\\/~])/.test(text)) return null;
  return text;
}

function error(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function serviceOf(ctx, name, getter) {
  if (typeof getter === "function") {
    try { return getter() || null; } catch { return null; }
  }
  if (!ctx) return null;
  let value = null;
  try {
    if (typeof ctx.get === "function") value = ctx.get(name);
  } catch { value = null; }
  if (value == null) {
    try { value = ctx[name]; } catch { value = null; }
  }
  return value || null;
}

function newRootState() {
  return {
    status: "unknown",
    reason: "not_observed",
    lastAttemptAt: null,
    observedAt: null,
    attemptedAt: null,
    inflight: null,
    needsReconcile: false,
    allNodes: new Map(),
    liveIds: new Set(),
    runIds: new Map(),
    nextOrder: 0,
    pendingEvents: [],
  };
}

function resetData(st) {
  st.allNodes = new Map();
  st.liveIds = new Set();
  st.runIds = new Map();
  st.nextOrder = 0;
  // pendingEvents 是已收到但尚未重放的权威事件缓冲，不属于投影数据，绝不能由 resetData 清空。
}

function isoOf(ms) {
  try {
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  } catch { return null; }
}

export function createNativeSubagentManager({
  ctx = null,
  engine = null,
  now = () => Date.now(),
  ttlMs = DEFAULT_TTL_MS,
  listTimeoutMs = DEFAULT_LIST_TIMEOUT_MS,
  logger = () => {},
  getActiveProjectOwners = null,
  getManagedSessionIds = null,
  getSubagents = null,
  getAgents = null,
} = {}) {
  const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 0 ? Number(ttlMs) : DEFAULT_TTL_MS;
  const listTimeout = Number.isFinite(Number(listTimeoutMs)) && Number(listTimeoutMs) > 0 ? Number(listTimeoutMs) : DEFAULT_LIST_TIMEOUT_MS;
  const states = new Map();
  let disposed = false;

  function clock() {
    try {
      const value = Number(now());
      return Number.isFinite(value) ? value : Date.now();
    } catch { return Date.now(); }
  }

  function resolveSubagents() {
    return serviceOf(ctx, "subagents", getSubagents);
  }

  function resolveAgents() {
    return serviceOf(ctx, "agents", getAgents);
  }

  function defaultActiveProjectOwners() {
    if (!engine || typeof engine.projectOwnersView !== "function") return [];
    const view = engine.projectOwnersView();
    const out = [];
    const seen = new Set();
    const workspaces = Array.isArray(view?.workspaces) ? view.workspaces : [];
    for (const ws of workspaces) {
      const primary = ws?.primary;
      if (!primary || typeof primary !== "object") continue;
      if (String(primary.state || "") !== "active") continue;
      const sessionId = cleanId(primary.sessionId);
      if (!sessionId || seen.has(sessionId)) continue;
      seen.add(sessionId);
      out.push({ sessionId, workspaceId: ws.workspaceId ?? null });
    }
    return out;
  }

  function activeProjectOwners() {
    if (disposed) return [];
    if (typeof getActiveProjectOwners === "function") {
      const list = getActiveProjectOwners();
      if (!Array.isArray(list)) return [];
      const out = [];
      const seen = new Set();
      for (const item of list) {
        const sessionId = cleanId(typeof item === "string" ? item : item?.sessionId);
        if (!sessionId || seen.has(sessionId)) continue;
        seen.add(sessionId);
        out.push({ sessionId, workspaceId: item && typeof item === "object" ? (item.workspaceId ?? null) : null });
      }
      return out;
    }
    return defaultActiveProjectOwners();
  }

  function defaultManagedSessionIds() {
    const set = new Set();
    const add = (value) => { const id = cleanId(value); if (id) set.add(id); };
    try {
      const teams = engine?.runner?.teams;
      const list = teams && typeof teams.list === "function" ? teams.list() : [];
      for (const team of Array.isArray(list) ? list : []) {
        if (!team || typeof team !== "object") continue;
        add(team.leadSessionId);
        add(team.lead?.sessionId);
        for (const collection of [team.members, team.rejected]) {
          for (const member of Array.isArray(collection) ? collection : []) {
            if (typeof member === "string") add(member);
            else { add(member?.subagentId); add(member?.sessionId); }
          }
        }
      }
    } catch (err) {
      logger(`native-subagents: team lookup failed: ${String(err?.message || err).slice(0, 200)}`);
    }
    // 真实 ClusterEngine 的 campaign 索引/快照在 engine.store（不是 engine 本身）；
    // 只认这两个真实方法，找不到就抛错让上层按 unknown/managed_lookup_failed 处理（不能静默当空集）。
    const store = engine && engine.store;
    if (!store || typeof store.listCampaigns !== "function") {
      throw new Error("campaign store listCampaigns unavailable");
    }
    let summaries;
    try {
      summaries = store.listCampaigns();
    } catch (err) {
      throw new Error(`campaign store listCampaigns failed: ${String(err?.message || err).slice(0, 160)}`);
    }
    if (!Array.isArray(summaries)) throw new Error("campaign store listCampaigns returned non-array");
    for (const summary of summaries) {
      if (!summary || typeof summary !== "object") continue;
      // store.listCampaigns() 是 state 索引摘要（nodes 是计数，不含节点会话）。受管节点/已观测子代理
      // 必须从 store.getCampaign() 的完整快照读取，否则原生树会把 campaign 子代理重复算成项目负责人的原生子代理。
      let campaign = summary;
      if (!Array.isArray(campaign.nodes)) {
        if (typeof store.getCampaign !== "function") throw new Error("campaign store getCampaign unavailable");
        try {
          const full = store.getCampaign(campaign.id);
          if (full && typeof full === "object") campaign = full;
        } catch (err) {
          logger(`native-subagents: campaign ${String(campaign.id).slice(0, 80)} unavailable: ${String(err?.message || err).slice(0, 120)}`);
          throw new Error("campaign store getCampaign failed");
        }
      }
      add(campaign.supervisor && campaign.supervisor.sessionId);
      add(campaign.singleInterface && campaign.singleInterface.sessionId);
      for (const node of Array.isArray(campaign.nodes) ? campaign.nodes : []) {
        if (!node || typeof node !== "object") continue;
        add(node.sessionId);
        add(node.producerSession);
        add(node.workerSession);
        add(node.verifySession);
        for (const key of ["sessionIds"]) {
          for (const id of Array.isArray(node[key]) ? node[key] : []) add(typeof id === "string" ? id : id?.sessionId);
        }
        add(node.team?.leadSessionId);
        for (const collection of [node.team?.members, node.team?.rejected]) {
          for (const member of Array.isArray(collection) ? collection : []) add(member?.subagentId || (typeof member === "string" ? member : null));
        }
      }
      // 面板已观测到的 campaign 子代理同样归 campaign 口径，不在原生列表重复计数。
      for (const observed of Array.isArray(campaign.observedSubagents) ? campaign.observedSubagents : []) {
        add(typeof observed === "string" ? observed : (observed?.id || observed?.sessionId));
      }
    }
    return set;
  }

  function managedSessionIds() {
    if (typeof getManagedSessionIds === "function") {
      const value = getManagedSessionIds();
      if (value instanceof Set) return value;
      if (Array.isArray(value)) return new Set(value.map(cleanId).filter(Boolean));
      return new Set();
    }
    return defaultManagedSessionIds();
  }

  function chainInfo(id, st, rootId) {
    // 返回 {ok, depth, path, managedAncestor}；按精确父子链走到 root。
    const names = [];
    let cur = cleanId(id);
    let depth = 0;
    const seen = new Set();
    while (cur) {
      if (seen.has(cur)) return { ok: false, depth: 0, path: null, names: [] };
      seen.add(cur);
      if (cur === rootId) return { ok: true, depth, path: names.length ? names.join("/") : null, names };
      const row = st.allNodes.get(cur);
      if (!row) return { ok: false, depth: 0, path: null, names: [] };
      depth += 1;
      if (row.name) names.unshift(row.name);
      cur = row.parentId;
    }
    return { ok: false, depth: 0, path: null, names: [] };
  }

  async function reconcileRoot(rootId, st) {
    const attemptAt = clock();
    st.lastAttemptAt = attemptAt;
    st.attemptedAt = isoOf(attemptAt);
    st.needsReconcile = false;
    const finishUnknown = (status, reason) => {
      st.status = status;
      st.reason = reason;
      st.observedAt = null;
      // resetData 不触碰 pendingEvents：对账失败/未知期间收到的事件保留到下次成功对账重放。
      resetData(st);
    };

    const agents = resolveAgents();
    if (!agents || typeof agents.get !== "function") return finishUnknown("unavailable", "agents_unavailable");
    let rootAgent = null;
    try { rootAgent = agents.get(rootId); } catch { rootAgent = null; }
    if (!rootAgent) return finishUnknown("unknown", "root_not_live");

    const subagents = resolveSubagents();
    if (!subagents || typeof subagents.listDescendants !== "function") {
      return finishUnknown("unavailable", "list_unavailable");
    }

    let rows;
    let listTimer = null;
    let timedOut = false;
    try {
      let signal;
      try {
        if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
          signal = AbortSignal.timeout(listTimeout);
        }
      } catch { signal = undefined; }
      const listed = Promise.resolve().then(() => subagents.listDescendants(rootId, signal));
      rows = await Promise.race([
        listed,
        new Promise((_, reject) => {
          listTimer = setTimeout(() => {
            timedOut = true;
            const err = new Error("listDescendants timeout");
            err.code = "NATIVE_LIST_TIMEOUT";
            reject(err);
          }, listTimeout);
        }),
      ]);
    } catch (err) {
      const timeout = timedOut || err?.code === "NATIVE_LIST_TIMEOUT" || err?.name === "TimeoutError" || err?.name === "AbortError";
      logger(`native-subagents: listDescendants ${timeout ? "timed out" : "failed"} for a 项目负责人 root: ${String(err?.message || err).slice(0, 200)}`);
      return finishUnknown("unknown", timeout ? "list_timeout" : "list_failed");
    } finally {
      if (listTimer) clearTimeout(listTimer);
    }
    if (!Array.isArray(rows)) return finishUnknown("unknown", "list_invalid");
    // 拉取期间 root 可能已不在 / 已不在岗：不把陈旧结果当 ok。
    try {
      if (!agents.get(rootId)) return finishUnknown("unknown", "root_not_live");
    } catch {
      return finishUnknown("unknown", "root_not_live");
    }
    try {
      const activeNow = activeProjectOwners();
      if (!activeNow.some((c) => c.sessionId === rootId)) return finishUnknown("unknown", "not_active_primary");
    } catch {
      return finishUnknown("unknown", "active_lookup_failed");
    }

    const prev = st;
    const prevLive = new Set(prev.liveIds);
    const prevRun = new Map(prev.runIds);
    const prevRows = prev.allNodes;
    const nextAll = new Map();
    const nextLive = new Set();
    const nextRun = new Map();
    let order = 0;

    for (const raw of rows) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return finishUnknown("unknown", "invalid_row");
      if (raw.kind === "diagnostic") {
        const reason = cleanText(raw.reason, 40) || "unknown";
        return finishUnknown("unknown", `diagnostic_${reason}`);
      }
      if (raw.kind !== "child") return finishUnknown("unknown", "unexpected_row");
      const id = cleanId(raw.id);
      if (!id || id === rootId) return finishUnknown("unknown", "invalid_row");
      if (nextAll.has(id)) return finishUnknown("unknown", "duplicate_row");
      const parentId = cleanId(raw.parentId);
      if (!parentId) return finishUnknown("unknown", "invalid_row");
      const activity = raw.activity === "running" ? "running" : (raw.activity === "inactive" ? "inactive" : null);
      if (!activity) return finishUnknown("unknown", "invalid_row");
      const name = cleanText(raw.name, MAX_NAME);
      const row = {
        id,
        parentId,
        name,
        label: cleanText(raw.label, MAX_LABEL),
        mode: cleanText(raw.mode, MAX_MODE),
        path: logicalPath(raw.path),
        activity,
        depth: 0,
        order: order++,
        startedAt: prevLive.has(id) && prevRows.get(id)?.startedAt ? prevRows.get(id).startedAt : null,
      };
      nextAll.set(id, row);
    }

    // 父链必须存在且最终到达 root（允许中途父节点 inactive，但 row 必须在本次列表里）。
    for (const row of nextAll.values()) {
      const chain = chainInfo(row.id, { allNodes: nextAll }, rootId);
      if (!chain.ok) return finishUnknown("unknown", "orphan_row");
      row.depth = chain.depth;
      if (!row.path) row.path = chain.path;
    }
    for (const row of nextAll.values()) {
      if (row.activity !== "running") continue;
      nextLive.add(row.id);
      if (prevLive.has(row.id)) {
        nextRun.set(row.id, prevRun.has(row.id) ? prevRun.get(row.id) : null);
      } else {
        // 冷恢复/新出现的驻留节点：宿主 live 身份未变，但 runId 未知，等 start 事件或后续对账。
        nextLive.add(row.id);
      }
    }
    st.allNodes = nextAll;
    st.liveIds = nextLive;
    st.runIds = nextRun;
    st.nextOrder = order;
    st.status = "ok";
    st.reason = null;
    st.observedAt = st.attemptedAt;
    return st;
  }

  function refresh({ force = false } = {}) {
    if (disposed) return Promise.resolve();
    let active;
    try { active = activeProjectOwners(); } catch (err) {
      logger(`native-subagents: active 项目负责人 lookup failed: ${String(err?.message || err).slice(0, 200)}`);
      return Promise.resolve();
    }
    const activeIds = new Set(active.map((c) => c.sessionId));
    for (const rootId of Array.from(states.keys())) {
      if (!activeIds.has(rootId)) states.delete(rootId);
    }
    const nowMs = clock();
    const waits = [];
    for (const rootId of activeIds) {
      let st = states.get(rootId);
      if (!st) { st = newRootState(); states.set(rootId, st); }
      if (st.inflight) { waits.push(st.inflight); continue; }
      const fresh = st.lastAttemptAt !== null && (nowMs - st.lastAttemptAt) < ttl;
      if (!force && fresh && !st.needsReconcile) continue;
      const task = reconcileRoot(rootId, st).catch((err) => {
        logger(`native-subagents: reconcile crashed: ${String(err?.message || err).slice(0, 200)}`);
        const pending = st.pendingEvents;
        st.status = "unknown";
        st.reason = "reconcile_failed";
        st.observedAt = null;
        resetData(st);
        st.pendingEvents = pending;
        return st;
      }).finally(() => {
        if (st.inflight === task) st.inflight = null;
        // 只有成功对账后才重放；失败时保留 pending，避免丢事件并防止用半棵树冒充完整。
        if (st.status === "ok") {
          const pending = st.pendingEvents.splice(0);
          for (const [pendingInfo, pendingPhase] of pending) handleHostEvent(pendingInfo, pendingPhase, st);
        }
      });
      st.inflight = task;
      waits.push(task);
    }
    return Promise.all(waits).then(() => undefined);
  }

  function view(rootSessionId) {
    const rootId = cleanId(rootSessionId);
    const base = { status: "unknown", reason: null, observedAt: null, ttlMs: ttl, residentCount: null, executingCount: null, nodes: [] };
    if (disposed) return { ...base, reason: "disposed" };
    let active;
    try { active = activeProjectOwners(); } catch { return { ...base, reason: "active_lookup_failed" }; }
    if (!rootId || !active.some((c) => c.sessionId === rootId)) return { ...base, reason: "not_active_primary" };
    const agents = resolveAgents();
    if (!agents || typeof agents.get !== "function") return { ...base, status: "unavailable", reason: "agents_unavailable" };
    let rootAgent = null;
    try { rootAgent = agents.get(rootId); } catch { rootAgent = null; }
    if (!rootAgent) return { ...base, reason: "root_not_live" };
    const st = states.get(rootId);
    if (!st || st.lastAttemptAt === null) return { ...base, reason: "not_observed" };
    if (st.status !== "ok") {
      return { ...base, status: st.status, reason: st.reason || "unknown", observedAt: st.observedAt };
    }
    let managed;
    try { managed = managedSessionIds(); } catch (err) {
      logger(`native-subagents: managed lookup failed: ${String(err?.message || err).slice(0, 200)}`);
      return { ...base, reason: "managed_lookup_failed" };
    }
    const nodes = [];
    for (const id of st.liveIds) {
      const row = st.allNodes.get(id);
      if (!row || row.activity !== "running") continue;
      // 精确父子链：任一祖先（含自身）是受管节点 → 整棵子树归 campaign/team，不进原生口径。
      let cur = id;
      let excluded = false;
      const seen = new Set();
      while (cur) {
        if (seen.has(cur)) { excluded = true; break; }
        seen.add(cur);
        // root 自身永远是项目负责人（cluster_run 会把 supervisor/singleInterface 记成它）；
        // 受管判断只作用于 root 以下的节点，否则项目负责人 root 被当受管会吞掉整棵树。
        if (cur === rootId) break;
        if (managed.has(cur)) { excluded = true; break; }
        const ancestor = st.allNodes.get(cur);
        if (!ancestor) { excluded = true; break; }
        cur = ancestor.parentId;
      }
      if (excluded) continue;
      let executing = false;
      try { executing = agents.get(id)?.status === "running"; } catch { executing = false; }
      nodes.push({
        id: row.id,
        parentId: row.parentId,
        depth: row.depth,
        path: row.path,
        name: row.name,
        label: row.label,
        mode: row.mode,
        activity: "running",
        live: true,
        executing: executing === true,
        startedAt: row.startedAt,
      });
    }
    nodes.sort((a, b) => {
      const ao = st.allNodes.get(a.id)?.order ?? 0;
      const bo = st.allNodes.get(b.id)?.order ?? 0;
      return ao - bo;
    });
    return {
      status: "ok",
      reason: null,
      observedAt: st.observedAt,
      ttlMs: ttl,
      residentCount: nodes.length,
      executingCount: nodes.reduce((n, node) => n + (node.executing ? 1 : 0), 0),
      nodes,
    };
  }

  function handleHostEvent(info, phase, onlyState = null) {
    try {
      if (disposed || !info || typeof info !== "object") return false;
      const event = String(phase || phase?.name || "").toLowerCase();
      const isStart = event === "start" || event === "subagent/start";
      const isEnd = event === "end" || event === "subagent/end";
      if (!isStart && !isEnd) return false;
      const id = cleanId(info.id);
      const runId = cleanId(info.runId);
      if (!id) return false;
      const parentId = cleanId(info.parentSessionId);
      for (const [rootId, st] of states) {
        if (onlyState && st !== onlyState) continue;
        // 对账进行中或当前状态 unknown：不丢权威事件，排入 pending，待成功对账后按树规则重放。
        if (st.inflight || st.status !== "ok") {
          if (!onlyState) st.pendingEvents.push([info, phase]);
          continue;
        }
        if (isStart) {
          if (!parentId) continue;
          if (parentId !== rootId && !st.liveIds.has(parentId)) continue;
          if (id === rootId) continue;
          if (st.liveIds.has(id)) {
            const current = st.runIds.get(id);
            const row = st.allNodes.get(id);
            if (current != null && runId && current === runId) return true;
            if (runId) st.runIds.set(id, runId);
            if (row) row.startedAt = isoOf(clock());
            return true;
          }
          const parentRow = parentId === rootId ? null : st.allNodes.get(parentId);
          if (parentId !== rootId && !parentRow) continue;
          const row = {
            id,
            parentId,
            name: null,
            label: null,
            mode: null,
            path: null,
            activity: "running",
            depth: parentRow ? parentRow.depth + 1 : 1,
            order: st.nextOrder++,
            startedAt: isoOf(clock()),
          };
          st.allNodes.set(id, row);
          st.liveIds.add(id);
          if (runId) st.runIds.set(id, runId);
          else st.runIds.delete(id);
          return true;
        }
        // end：只移除当前 runId 精确匹配的节点。
        if (parentId && parentId !== rootId) {
          const row = st.allNodes.get(id);
          if (!row || row.parentId !== parentId) continue;
        }
        if (!st.liveIds.has(id)) continue;
        const current = st.runIds.get(id);
        if (current == null || !runId) {
          // 当前 runId 未知（对账后发现、尚未收到 start）：不猜、不删，下一次刷新强制对账。
          st.needsReconcile = true;
          return false;
        }
        if (current !== runId) return false;
        st.liveIds.delete(id);
        st.runIds.delete(id);
        const row = st.allNodes.get(id);
        if (row) row.activity = "inactive";
        return true;
      }
      return false;
    } catch (err) {
      logger(`native-subagents: event handling failed: ${String(err?.message || err).slice(0, 200)}`);
      return false;
    }
  }

  /**
   * 动作前校验：projectOwner 是 active primary、target 是当前该项目负责人树内驻留节点、root 与 target 均有精确 live agent。
   * 注：这里的树已剔除受管节点；受管 campaign/team 会话只能走治理通道，不走原生动作。
   */
  async function resolveActionTarget(projectOwnerSessionId, targetSessionId) {
    const projectOwnerId = cleanId(projectOwnerSessionId);
    const targetId = cleanId(targetSessionId);
    if (!projectOwnerId || !targetId) throw error(400, "invalid_request", "projectOwnerSessionId 与 targetSessionId 必须是有效会话 id");
    if (disposed) throw error(503, "native_unavailable", "原生子代理观测未启用");
    let active;
    try { active = activeProjectOwners(); } catch { active = []; }
    if (!active.some((c) => c.sessionId === projectOwnerId)) throw error(409, "native_projectOwner_not_active", "项目负责人不在岗（非 active primary），不能管理原生子代理");
    await refresh({ force: true });
    const projection = view(projectOwnerId);
    if (projection.status !== "ok") throw error(503, "native_unavailable", "原生子代理状态未知，暂时不能操作");
    const node = projection.nodes.find((n) => n.id === targetId);
    if (!node || node.activity !== "running" || node.live !== true) {
      throw error(409, "native_target_not_live", "目标不是该项目负责人当前树内的存活原生子代理");
    }
    const agents = resolveAgents();
    if (!agents || typeof agents.get !== "function") throw error(503, "native_unavailable", "宿主 agents 服务不可用");
    let projectOwnerAgent = null;
    let targetAgent = null;
    try { projectOwnerAgent = agents.get(projectOwnerId); targetAgent = agents.get(targetId); } catch { projectOwnerAgent = null; targetAgent = null; }
    if (!projectOwnerAgent) throw error(409, "native_projectOwner_not_active", "项目负责人会话已不再存活");
    if (!targetAgent) throw error(409, "native_target_not_live", "目标子代理已不再存活");
    return { projectOwnerId, targetId, projectOwnerAgent, targetAgent };
  }

  function actionSignal() {
    try {
      if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") return AbortSignal.timeout(15_000);
    } catch { /* ignore */ }
    try {
      if (typeof AbortController === "function") return new AbortController().signal;
    } catch { /* ignore */ }
    return undefined;
  }

  async function sendMessage({ projectOwnerSessionId, targetSessionId, message } = {}) {
    if (typeof message !== "string") throw error(400, "invalid_request", "message 必须是非空字符串");
    const text = message.replace(/\r\n/g, "\n").trim();
    if (!text) throw error(400, "invalid_request", "消息不能为空");
    if (text.length > 4000) throw error(400, "invalid_request", "消息过长（最多 4000 字）");
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) throw error(400, "invalid_request", "消息包含非法控制字符");
    const { projectOwnerId, targetId, projectOwnerAgent } = await resolveActionTarget(projectOwnerSessionId, targetSessionId);
    const subagents = resolveSubagents();
    if (!subagents || typeof subagents.sendMessage !== "function") throw error(503, "native_unavailable", "宿主未提供子代理消息接口");
    let result;
    try {
      result = await subagents.sendMessage(projectOwnerAgent, targetId, [{ type: "text", text }], { signal: actionSignal() });
    } catch (err) {
      logger(`native-subagents: sendMessage failed: ${String(err?.code || err?.message || err).slice(0, 200)}`);
      throw error(409, "native_send_failed", "宿主未接受发消息请求（目标可能已结束或不是项目负责人的直接子代理）");
    }
    return {
      ok: true,
      accepted: true,
      projectOwnerSessionId: projectOwnerId,
      targetSessionId: targetId,
      messageId: typeof result === "string" ? result : (typeof result?.id === "string" ? result.id : null),
    };
  }

  async function interrupt({ projectOwnerSessionId, targetSessionId } = {}) {
    const { projectOwnerId, targetId, projectOwnerAgent } = await resolveActionTarget(projectOwnerSessionId, targetSessionId);
    const subagents = resolveSubagents();
    if (!subagents || typeof subagents.interrupt !== "function") throw error(503, "native_unavailable", "宿主未提供子代理停止接口");
    let result;
    try {
      result = await subagents.interrupt(targetId, { kind: "ancestor", agent: projectOwnerAgent });
    } catch (err) {
      logger(`native-subagents: interrupt failed: ${String(err?.code || err?.message || err).slice(0, 200)}`);
      throw error(409, "native_interrupt_failed", "宿主未接受停止请求（目标可能已结束或不在该项目负责人的 live 祖先链上）");
    }
    // 宿主 interrupt 是 fire-and-return，通常没有返回值：只能确认调用返回未抛错（请求已发出），
    // 不能据此声称已停止或已真正派发。宿主若明确回布尔值才透传；绝不伪称 stopped，不级联子代理。
    const hostReported = typeof result === "boolean" ? result : null;
    return {
      ok: true,
      requested: true,
      accepted: hostReported === false ? false : true,
      dispatched: hostReported === true ? true : null,
      projectOwnerSessionId: projectOwnerId,
      targetSessionId: targetId,
    };
  }

  function dispose() {
    disposed = true;
    for (const st of states.values()) {
      resetData(st);
      st.status = "unknown";
      st.reason = "disposed";
      st.observedAt = null;
      st.inflight = null;
    }
    states.clear();
  }

  return {
    ttlMs: ttl,
    listTimeoutMs: listTimeout,
    refresh,
    view,
    handleHostEvent,
    sendMessage,
    interrupt,
    activeProjectOwners,
    managedSessionIds,
    resolveSubagents,
    resolveAgents,
    dispose,
    _states: states,
  };
}
