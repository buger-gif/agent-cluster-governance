/**
 * workspace-tools.js — 跨工作区工具（参照 dsh-cyber-im-avatar 的 workspace-tool.js）。
 * 改编自 cyber-im-avatar（https://github.com/buger-gif/cyber-im-avatar），Copyright (c) 2026 cyber-im-avatar contributors，MIT License，See NOTICE。
 * 三个 agent 工具（W42 起）：
 *   - cluster_workspace_list：列出 DSH 已登记工作区 + 当前会话所在工作区（只读）。
 *   - cluster_workspace_open：在目标工作区新开一个普通 DSH 会话，把自包含简报发过去。
 *
 * 与 IM 实现的差异：
 *   1) 工作区表直接用宿主 `workspaceRegistry`（list/resolveByPath），不再读 workspace.json；
 *   2) 挂载前先查 `ctx.tools.get(name)`，同名工具已存在（宿主或其它插件）就跳过，不重复挂载；
 *   3) W42 起 `cluster_workspace_open` 默认自动纳管（attach mode=auto）：先 attach
 *      成功才投递简报，attach 失败不投递（`attach_failed`，不产生"裸会话"）；
 *   4) 另挂 `cluster_message`：跨工作区给既有会话发消息（steer，不新建）。
 */
import { randomUUID } from "node:crypto";
import { actorFromTool } from "./actor.js";
import fs from "node:fs";
import path from "node:path";
import { workspaceToolRows } from "./workspace-path.js";
import { resolvedAgentOf } from "./host-results.js";

const RATE_WINDOW_MS = 10 * 60_000;
const RATE_MAX = 5;
const MAX_LIST = 50;
const MAX_TASK = 4000;

/** 兼容宿主对象/ctx 两种形状。 */
function getService(ctx, name) {
  if (!ctx) return undefined;
  try {
    if (typeof ctx.get === "function") {
      const value = ctx.get(name);
      if (value) return value;
    }
  } catch {
    /* 可选服务：探测失败按缺失处理 */
  }
  try {
    return ctx[name] || undefined;
  } catch {
    return undefined;
  }
}

function oneLine(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function canon(raw) {
  const s = String(raw || "");
  if (!s) return "";
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(s) : fs.realpathSync(s);
  } catch {
    return path.resolve(s);
  }
}

function samePath(a, b) {
  const x = canon(a);
  return !!x && x === canon(b);
}

function cwdOf(agent) {
  return String(agent?.session?.header?.cwd || agent?.session?.cwd || agent?.cwd || "");
}

function senderIdOf(agent) {
  return String(agent?.id || agent?.session?.id || "");
}

function short(value) {
  return String(value?.message || value?.name || value || "").slice(0, 160);
}

function registryOf(ctx) {
  return getService(ctx, "workspaceRegistry");
}

/** registry.list() → 工具行；拿不到 registry 时返回 null（fail-closed，不猜路径）。 */
function rowsOf(registry) {
  return workspaceToolRows(registry);
}

function ambiguous(rows) {
  return {
    ok: false,
    reason: "ambiguous",
    candidates: rows.slice(0, 5).map((w) => `${oneLine(w.title)} · ${w.path}`),
  };
}

/** 标题 / 路径 / id → 工作区行；同层多命中回候选，不猜。 */
export function resolveWorkspaceRow(rows, query) {
  const q = String(query || "").trim();
  if (!q) return { ok: false, reason: "bad_request" };
  if (path.isAbsolute(q)) {
    const hit = rows.find((w) => samePath(w.path, q));
    return hit ? { ok: true, workspace: hit } : { ok: false, reason: "not_registered" };
  }
  const byId = rows.filter((w) => w.id && w.id === q);
  if (byId.length === 1) return { ok: true, workspace: byId[0] };
  if (byId.length > 1) return ambiguous(byId);
  const exact = rows.filter((w) => oneLine(w.title) === q);
  if (exact.length === 1) return { ok: true, workspace: exact[0] };
  if (exact.length > 1) return ambiguous(exact);
  const lower = q.toLowerCase();
  const insensitive = rows.filter((w) => oneLine(w.title).toLowerCase() === lower);
  if (insensitive.length === 1) return { ok: true, workspace: insensitive[0] };
  if (insensitive.length > 1) return ambiguous(insensitive);
  if (q.length < 2) return { ok: false, reason: "not_registered" };
  const sub = rows.filter((w) => oneLine(w.title).toLowerCase().includes(lower) ||
    String(w.path || "").toLowerCase().includes(lower));
  if (sub.length === 1) return { ok: true, workspace: sub[0] };
  if (sub.length > 1) return ambiguous(sub);
  return { ok: false, reason: "not_registered" };
}

function audit(stateDir, record) {
  if (!stateDir) return;
  try {
    const dir = path.join(stateDir, "logs");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(dir, "workspace.jsonl"),
      JSON.stringify({ at: new Date().toISOString(), ...record }) + "\n", { mode: 0o600 });
  } catch {
    /* 审计失败不影响建会话 */
  }
}

function buildTaskMessage({ senderId, workspace, task }) {
  return [
    `【跨工作区任务】来自 DSH 会话 ${senderId}（由该会话发起）`,
    `工作区：${workspace.title}（${workspace.path}）`,
    "只改这个工作区。要动别的目录、对外发布或需要凭据，停下来，用 session_send 或回报发起会话。",
    "",
    task,
    "",
    `完成后把结论回报 ${senderId}：改了什么、怎么验证的、还没做什么、要不要本人拍板。`,
  ].join("\n");
}

/**
 * 挂载工具：同名工具已存在就跳过（宿主/其它插件优先），绝不因冲突让插件加载失败。
 * @returns {{mounted: string[], skipped: string[], dispose(): void}}
 */
export function mountWorkspaceTools(toolsSvc, definitions, { log } = {}) {
  const mounted = [];
  const skipped = [];
  for (const definition of definitions) {
    let existing;
    try {
      existing = typeof toolsSvc.get === "function" ? toolsSvc.get(definition.name) : undefined;
    } catch {
      existing = undefined;
    }
    if (existing) {
      skipped.push(definition.name);
      try { log?.(`跨工作区工具 ${definition.name} 已存在（${existing.description ? "其它注册方" : "未知"}），跳过挂载`); } catch { /* noop */ }
      continue;
    }
    try {
      mounted.push({ name: definition.name, dispose: toolsSvc.register(definition) });
    } catch (error) {
      skipped.push(definition.name);
      try { log?.(`跨工作区工具 ${definition.name} 挂载失败（${short(error)}），已跳过`); } catch { /* noop */ }
    }
  }
  return {
    mounted: mounted.map((item) => item.name),
    skipped,
    dispose() {
      for (const item of mounted.reverse()) {
        try { item.dispose?.(); } catch { /* 单个注销失败不阻断 */ }
      }
    },
  };
}

export function createWorkspaceToolDefinitions({ ctx, stateDir, log, engine } = {}) {
  const rate = new Map();
  const rateLimited = (sid) => {
    const now = Date.now();
    const recent = (rate.get(sid) || []).filter((t) => now - t < RATE_WINDOW_MS);
    if (recent.length >= RATE_MAX) { rate.set(sid, recent); return true; }
    recent.push(now);
    rate.set(sid, recent);
    return false;
  };
  const messageRate = new Map();
  const messageLimited = (sid) => {
    const now = Date.now();
    const recent = (messageRate.get(sid) || []).filter((t) => now - t < RATE_WINDOW_MS);
    if (recent.length >= 20) { messageRate.set(sid, recent); return true; }
    recent.push(now);
    messageRate.set(sid, recent);
    return false;
  };

  const listTool = {
    name: "cluster_workspace_list",
    description: "列出本机 DSH 已登记的工作区（标题/绝对路径/会话数）与当前会话所在工作区。跨工作区前先确认路径，不按印象猜。只读。",
    parameters: { type: "object", properties: {} },
    output: {
      schema: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          reason: { type: "string" },
          detail: { type: "string" },
          current: {
            type: "object",
            properties: {
              cwd: { type: "string" }, id: { type: "string" },
              title: { type: "string" }, registered: { type: "boolean" },
            },
          },
          default_path: { type: "string" },
          workspaces: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" }, title: { type: "string" },
                path: { type: "string" }, is_default: { type: "boolean" },
                exists: { type: "boolean" }, sessions: { type: "number" },
              },
            },
          },
          truncated: { type: "boolean" },
        },
        required: ["ok"],
      },
      render(_args, value) {
        if (!value || !value.ok) return [{ type: "text", text: "没查到工作区：" + ((value && (value.detail || value.reason)) || "未知原因") }];
        const cur = value.current || {};
        const lines = [
          cur.registered ? `当前会话工作区：${cur.title}（${cur.cwd}）` : `当前会话工作区：${cur.cwd || "未知"}（未登记）`,
          `默认工作区：${value.default_path || "跟随 DSH"}`,
        ];
        for (const w of value.workspaces || []) {
          lines.push(`- ${w.title} · ${w.path}` + (w.is_default ? " · 默认" : "") + (w.exists ? "" : " · 目录不存在"));
        }
        if (value.truncated) lines.push(`（只列前 ${(value.workspaces || []).length} 个）`);
        return [{ type: "text", text: lines.join("\n") }];
      },
    },
    async execute(_args, exec) {
      const registry = registryOf(ctx);
      const rows = rowsOf(registry);
      if (!rows) return { ok: false, reason: "host_unavailable", detail: "workspaceRegistry.list 不可用" };
      const workingDirectory = getService(ctx, "workingDirectory");
      const defaultPath = String(workingDirectory?.defaultDirectory || "");
      const decorated = rows.map((w) => ({ ...w, is_default: !!defaultPath && samePath(w.path, defaultPath) }));
      decorated.sort((a, b) => Number(!a.is_default) - Number(!b.is_default) ||
        String(a.title).localeCompare(String(b.title)));
      const cwd = cwdOf(exec?.agent);
      const current = { cwd, id: "", title: "", registered: false };
      const hit = cwd ? decorated.find((w) => samePath(w.path, cwd)) : undefined;
      if (hit) Object.assign(current, { id: hit.id, title: hit.title, registered: true });
      return {
        ok: true, current, default_path: defaultPath,
        workspaces: decorated.slice(0, MAX_LIST),
        truncated: decorated.length > MAX_LIST,
      };
    },
  };

  const openTool = {
    name: "cluster_workspace_open",
    description: "在指定 DSH 工作区新开一个任务会话并投递自包含简报，且在投递前自动纳入治理（adoption.mode=auto）：插件创建会话后先 attach 再发任务，会话一开始就受容量/账本/汇报约束。目标必须是已登记工作区；名称有歧义返回候选不猜。写任务请显式给 writeMode/stage/risk，否则按只读缺省声明并 warning。",
    parameters: {
      type: "object",
      properties: {
        workspace: { type: "string", description: "工作区标题、绝对路径或 id（cluster_workspace_list 返回）" },
        task: { type: "string", description: "自包含简报：背景、要改什么、验收标准、不要做什么（≤4000 字）" },
        objective: { type: "string", description: "治理目标（可选，缺省取 task 首行并截断）；写入 campaign.title" },
        risk: { type: "string", enum: ["r0", "r1", "r2", "r3"], description: "可选，缺省 r1；r2/r3 为不可逆声明" },
        writeMode: {
          type: "string",
          enum: ["readOnly", "partitioned", "shared"],
          description: "可选，缺省 readOnly；写任务必须显式给 partitioned/shared，否则按只读声明",
        },
        stage: { type: "string", enum: ["S0", "S1", "S2", "S3", "S4"], description: "可选，缺省 S1" },
        acceptance: {
          type: "object",
          additionalProperties: false,
          description: "可选；units 1..64、independentUnits ≤units、criteria ≤20 条、verify 缺省 false",
          properties: {
            units: { type: "integer" },
            independentUnits: { type: "integer" },
            criteria: { type: "array", items: { type: "string" } },
            verify: { type: "boolean" },
          },
        },
      },
      required: ["workspace", "task"],
    },
    output: {
      schema: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          reason: { type: "string" },
          detail: { type: "string" },
          candidates: { type: "array", items: { type: "string" } },
          session_id: { type: "string" },
          workspace: {
            type: "object",
            properties: { id: { type: "string" }, title: { type: "string" }, path: { type: "string" } },
          },
          cross_workspace: { type: "boolean" },
          delivery: { type: "string" },
          chars: { type: "number" },
          campaign_id: { type: "string" },
          adoption_mode: { type: "string" },
          warnings: { type: "array", items: { type: "string" } },
          fixHints: { type: "array", items: { type: "string" } },
        },
        required: ["ok"],
      },
      render(_args, value) {
        if (!value || !value.ok) {
          const reason = value && value.reason;
          let text;
          if (reason === "ambiguous") text = "没开：找到多个工作区，用完整标题或绝对路径再试。\n" + ((value.candidates || []).join("\n") || "（候选为空）");
          else if (reason === "not_registered") text = "没开：本机没有登记这个工作区；先在 DSH 里打开或添加该目录。";
          else if (reason === "too_long") text = "没开：任务简报超过 4000 字，拆短一点。";
          else if (reason === "rate_limited") text = "没开：10 分钟内开得太频繁，过一会再试。";
          else text = "没开：" + ((value && (value.detail || reason)) || "未知原因");
          return [{ type: "text", text }];
        }
        const warning = Array.isArray(value.warnings) && value.warnings.length
          ? `（${value.warnings.map((w) => w === "adopted_default_semantics" ? "按缺省只读语义纳管：写任务请显式给 writeMode/stage/risk" : w === "attached_unverified" ? "纳管时无法向宿主核实会话，已标记待核验" : w).join("；")}）`
          : "";
        return [{ type: "text", text: `已开任务会话 ${value.session_id}：${value.workspace.title}（${value.workspace.path}）；${value.chars} 字简报，${value.delivery === "wake" ? "已起一轮" : "已插到下一步前"}；已自动纳管 ${value.campaign_id}${warning}。` }];
      },
    },
    async execute(args, exec) {
      const sid = senderIdOf(exec?.agent);
      const query = String(args?.workspace || "").trim();
      const task = String(args?.task || "").trim();
      const base = { sender_session_id: sid, workspace_query: query, chars: task.length };
      const fail = (reason, extra = {}) => {
        audit(stateDir, { ...base, ...extra, ok: false, reason });
        return { ok: false, reason, ...extra };
      };
      if (!sid) return fail("no_sender");
      if (!query || !task) return fail("bad_request");
      if (task.length > MAX_TASK) return fail("too_long");
      if (rateLimited(sid)) return fail("rate_limited");

      const registry = registryOf(ctx);
      const rows = rowsOf(registry);
      if (!rows) return fail("host_unavailable");
      const hit = resolveWorkspaceRow(rows, query);
      if (!hit.ok) return fail(hit.reason, hit.candidates ? { candidates: hit.candidates } : {});
      const ws = hit.workspace;

      const sessionController = getService(ctx, "sessionController");
      if (!sessionController || typeof sessionController.create !== "function") return fail("host_unavailable", { detail: "sessionController.create 不可用" });
      if (!engine || typeof engine.attachSession !== "function") {
        return fail("attach_unavailable", { detail: "engine.attachSession 不可用", fixHints: ["插件未就绪或版本过旧；先修复插件再打开跨工作区会话"] });
      }
      let created;
      try {
        created = await sessionController.create({ workspaceId: ws.id });
      } catch (e) {
        return fail("create_failed", { detail: short(e) });
      }
      const newSid = String(created?.sessionId || created?.agent?.session?.id || created?.agent?.id || "");
      let newAgent = created?.agent || null;
      if (!newSid) return fail("create_failed");
      if (!newAgent && typeof sessionController.resolveAgent === "function") {
        try {
          const found = await sessionController.resolveAgent(newSid);
          newAgent = resolvedAgentOf(found);
        } catch { newAgent = null; }
      }
      if (!newAgent || typeof newAgent.steer !== "function") return fail("create_failed", { target_session_id: newSid, detail: "resolveAgent 没有返回可 steer 的 agent" });

      // 自动纳管必须发生在投递任务之前：会话创建后、任何任务输入前 attach。
      const explicitSemantics = Boolean(args?.risk || args?.writeMode || args?.stage);
      const risk = args?.risk || "r1";
      const writeMode = args?.writeMode || "readOnly";
      const stage = args?.stage || "S1";
      const objective = String(args?.objective || task.split("\n")[0]).trim().slice(0, 500) || "跨工作区任务";
      const attachActor = actorFromTool(exec);
      let attached = null;
      try {
        attached = await engine.attachSession({
          sessionId: newSid,
          objective,
          risk,
          writeMode,
          stage,
          acceptance: args?.acceptance,
          mode: "auto",
        }, attachActor);
      } catch (e) {
        return fail("attach_failed", { target_session_id: newSid, detail: short(e), fixHints: ["检查插件 engine 日志；会话已创建但未投递任务"] });
      }
      if (!attached || attached.ok === false) {
        return fail("attach_failed", {
          target_session_id: newSid,
          adopt_code: attached?.code || "internal_error",
          detail: attached?.error || "attachSession 未返回成功",
          fixHints: Array.isArray(attached?.fixHints) && attached.fixHints.length
            ? attached.fixHints
            : ["会话已创建但未投递任务；修好纳管问题后重试，或人类在面板用 cluster_attach 接管"],
        });
      }
      const warnings = Array.isArray(attached.warnings) ? attached.warnings.slice() : [];
      if (!explicitSemantics) warnings.push("adopted_default_semantics");

      const delivery = newAgent.status === "running" ? "steer" : "wake";
      try {
        newAgent.steer({
          id: randomUUID(),
          role: "user",
          content: [{ type: "text", text: buildTaskMessage({ senderId: sid, workspace: ws, task }) }],
          source: { kind: "agent-message", form: "relay", senderSessionId: sid },
        });
      } catch (e) {
        return fail("deliver_failed", { target_session_id: newSid, detail: short(e), campaign_id: attached.campaignId });
      }
      const cross = !!cwdOf(exec?.agent) && !samePath(cwdOf(exec?.agent), ws.path);
      audit(stateDir, { ...base, target_session_id: newSid, workspace_id: ws.id, workspace_path: ws.path, cross_workspace: cross, delivery, campaign_id: attached.campaignId, advance: "auto", ok: true, reason: "" });
      return {
        ok: true, session_id: newSid,
        workspace: { id: ws.id, title: ws.title, path: ws.path },
        cross_workspace: cross, delivery, chars: task.length,
        campaign_id: attached.campaignId,
        adoption_mode: "auto",
        warnings,
      };
    },
  };

  const messageTool = {
    name: "cluster_message",
    description: "给本机另一个已存在的 DSH 会话发一条消息（跨工作区可用）。消息以 agent 转交身份投递，运行中插到下一步前、空闲时直接起一轮。只用于本人明确指定会话的转告；目标必须存在。",
    parameters: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "目标 DSH 会话 id（session_list 返回）" },
        text: { type: "string", description: "消息正文，1–4000 字；不要夹带凭据" },
      },
      required: ["sessionId", "text"],
    },
    output: {
      schema: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          reason: { type: "string" },
          detail: { type: "string" },
          session_id: { type: "string" },
          delivery: { type: "string" },
          chars: { type: "number" },
          fixHints: { type: "array", items: { type: "string" } },
        },
        required: ["ok"],
      },
      render(_args, value) {
        if (!value || !value.ok) {
          const reason = value && value.reason;
          const text = reason === "rate_limited" ? "没发出：10 分钟内发得太频繁，过一会再试。"
            : reason === "session_not_found" ? "没发出：本机没有这个会话 id；先 session_list 确认。"
              : "没发出：" + ((value && (value.detail || reason)) || "未知原因");
          return [{ type: "text", text }];
        }
        return [{ type: "text", text: `已发给会话 ${value.session_id}（${value.chars} 字，${value.delivery === "steer" ? "插到下一步前" : "已起一轮"}）。` }];
      },
    },
    async execute(args, exec) {
      const sid = senderIdOf(exec?.agent);
      const target = String(args?.sessionId || "").trim();
      const text = String(args?.text || "").trim();
      const base = { sender_session_id: sid, target_session_id: target, chars: text.length, op: "message" };
      const fail = (reason, extra = {}) => {
        audit(stateDir, { ...base, ...extra, ok: false, reason });
        return { ok: false, reason, ...extra };
      };
      if (!sid) return fail("no_sender");
      if (!target || !text) return fail("bad_request");
      if (text.length > MAX_TASK) return fail("too_long", { fixHints: ["把消息拆短到 4000 字以内"] });
      if (messageLimited(sid)) return fail("rate_limited");
      const sessionController = getService(ctx, "sessionController");
      if (!sessionController || typeof sessionController.resolveAgent !== "function") return fail("host_unavailable");
      let found = null;
      try { found = await sessionController.resolveAgent(target); } catch (e) { return fail("deliver_failed", { detail: short(e) }); }
      const agent = resolvedAgentOf(found);
      if (!agent || typeof agent.steer !== "function") {
        return fail("session_not_found", { fixHints: ["用 session_list 确认会话 id；本机只允许已存在的会话"] });
      }
      const delivery = agent.status === "running" ? "steer" : "wake";
      try {
        agent.steer({
          id: randomUUID(),
          role: "user",
          content: [{ type: "text", text }],
          source: { kind: "agent-message", form: "relay", senderSessionId: sid },
        });
      } catch (e) {
        return fail("deliver_failed", { detail: short(e) });
      }
      audit(stateDir, { ...base, delivery, ok: true, reason: "" });
      return { ok: true, session_id: target, delivery, chars: text.length };
    },
  };

  return [listTool, openTool, messageTool];
}
