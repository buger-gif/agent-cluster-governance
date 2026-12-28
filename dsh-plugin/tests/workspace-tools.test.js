import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createWorkspaceToolDefinitions,
  mountWorkspaceTools,
  resolveWorkspaceRow,
} from "../lib/workspace-tools.js";

const ROWS = [
  { id: "ws-1", title: "示例工作区", path: "/home/user/example-workspace", exists: true, sessions: 2 },
  { id: "ws-2", title: "demo-app", path: "/home/user/demo-app", exists: true, sessions: 0 },
  { id: "ws-3", title: "demo-site", path: "/home/user/demo-site", exists: true, sessions: 1 },
];

/** DSH 0.4 workspaceRegistry：同步实体（无 .path）+ environments.mainDirectory() 主目录。 */
function registryFromViews(rows) {
  const entities = rows.map((row) => ({
    id: row.id,
    defaultEnvironmentId: `env-${row.id}`,
    title: row.title,
  }));
  const dirs = new Map(rows.map((row) => [`env-${row.id}`, row.path]));
  return {
    list: () => entities,
    get: (id) => entities.find((entity) => entity.id === id),
    resolveByPath: async (target) => entities.find((entity) => dirs.get(entity.defaultEnvironmentId) === target),
    environments: { mainDirectory: (environmentId) => dirs.get(environmentId) || "" },
  };
}

test("resolveWorkspaceRow：绝对路径 / id / 精确标题 / 忽略大小写 / 唯一子串 / 歧义 / 未登记", () => {
  assert.equal(resolveWorkspaceRow(ROWS, "/home/user/demo-app").workspace.id, "ws-2");
  assert.equal(resolveWorkspaceRow(ROWS, "ws-2").workspace.id, "ws-2");
  assert.equal(resolveWorkspaceRow(ROWS, "示例工作区").workspace.id, "ws-1");
  assert.equal(resolveWorkspaceRow(ROWS, "DEMO-APP").workspace.id, "ws-2");
  assert.equal(resolveWorkspaceRow(ROWS, "示例").workspace.id, "ws-1");
  const amb = resolveWorkspaceRow(ROWS, "demo");
  assert.equal(amb.ok, false);
  assert.equal(amb.reason, "ambiguous");
  assert.equal(amb.candidates.length, 2);
  assert.equal(resolveWorkspaceRow(ROWS, "不存在的工作区").reason, "not_registered");
  assert.equal(resolveWorkspaceRow(ROWS, "").reason, "bad_request");
  assert.equal(resolveWorkspaceRow(ROWS, "d").reason, "not_registered", "单字符子串不猜");
  assert.equal(resolveWorkspaceRow(ROWS, "/not/registered/path").reason, "not_registered");
});

test("mountWorkspaceTools：同名工具已存在就跳过，其余正常挂载；dispose 只注销自己注册的", () => {
  const registered = [];
  const disposed = [];
  const existing = { name: "cluster_workspace_open", description: "host tool" };
  const toolsSvc = {
    get(name) { return name === "cluster_workspace_open" ? existing : undefined; },
    register(def) { registered.push(def.name); return () => disposed.push(def.name); },
  };
  const defs = [{ name: "cluster_workspace_list" }, { name: "cluster_workspace_open" }];
  const logs = [];
  const mount = mountWorkspaceTools(toolsSvc, defs, { log: (m) => logs.push(m) });
  assert.deepEqual(mount.mounted, ["cluster_workspace_list"]);
  assert.deepEqual(mount.skipped, ["cluster_workspace_open"]);
  assert.deepEqual(registered, ["cluster_workspace_list"]);
  assert.match(logs.join(""), /cluster_workspace_open.*跳过挂载/);
  mount.dispose();
  assert.deepEqual(disposed, ["cluster_workspace_list"]);

  // 再次挂载：get 现在能查到全部同名工具 → 全部跳过
  const second = mountWorkspaceTools(
    { get: (name) => (name === "cluster_workspace_list" ? {} : existing), register: () => { throw new Error("不应注册"); } },
    defs,
  );
  assert.deepEqual(second.mounted, []);
  assert.deepEqual(second.skipped, ["cluster_workspace_list", "cluster_workspace_open"]);
});

test("mountWorkspaceTools：register 抛错按跳过处理，不阻断其余工具", () => {
  const defs = [{ name: "a" }, { name: "b" }];
  const mount = mountWorkspaceTools({
    get: () => undefined,
    register(def) { if (def.name === "a") throw new Error("boom"); return () => {}; },
  }, defs);
  assert.deepEqual(mount.mounted, ["b"]);
  assert.deepEqual(mount.skipped, ["a"]);
});

function hostFixture(options = {}) {
  const steered = [];
  const sessions = [];
  const order = [];
  const attachCalls = [];
  const engine = {
    async attachSession(request, actor) {
      attachCalls.push({ request, actor });
      order.push("attach");
      if (options.attachFailure) return options.attachFailure;
      return { ok: true, campaignId: `camp-${sessions.length}`, nodeId: "u1", mode: "auto", governedFrom: "2026-12-15T00:00:00.000Z", warnings: [] };
    },
  };
  const services = {
    workspaceRegistry: registryFromViews(ROWS),
    sessionController: {
      async create({ workspaceId }) {
        sessions.push(workspaceId);
        const agent = {
          id: `sess-${sessions.length}`,
          status: "idle",
          session: { header: { cwd: ROWS.find((r) => r.id === workspaceId).path } },
          steer(message) { order.push("steer"); steered.push({ id: this.id, message }); },
        };
        return { sessionId: agent.id, agent };
      },
      async resolveAgent() { return { error: "not_found" }; },
    },
  };
  return { ctx: { get: (name) => services[name] }, steered, sessions, order, attachCalls, engine };
}

test("cluster_workspace_list：返回当前工作区、默认路径与登记表", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-tools-"));
  const fx = hostFixture();
  fx.ctx.get = ((orig) => (name) => name === "workingDirectory" ? { defaultDirectory: "/home/user/demo-app" } : orig(name))(fx.ctx.get);
  const [list] = createWorkspaceToolDefinitions({ ctx: fx.ctx, stateDir: dir });
  const value = await list.execute({}, { agent: { id: "caller-1", session: { header: { cwd: "/home/user/demo-app" } } } });
  assert.equal(value.ok, true);
  assert.equal(value.workspaces[0].id, "ws-2");
  assert.equal(value.workspaces[0].is_default, true);
  assert.equal(value.default_path, "/home/user/demo-app");
  assert.equal(value.current.registered, true);
  assert.equal(value.current.id, "ws-2");
  assert.match(list.output.render({}, value)[0].text, /当前会话工作区：demo-app/);
});

test("cluster_workspace_open：在目标工作区新开会话并投递简报，写审计；歧义/未登记/超长/限流不建会话", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-tools-"));
  const fx = hostFixture();
  const defs = createWorkspaceToolDefinitions({ ctx: fx.ctx, stateDir: dir, engine: fx.engine });
  const open = defs.find((d) => d.name === "cluster_workspace_open");
  const exec = { agent: { id: "caller-9", session: { header: { cwd: "/home/user/example-workspace" } } } };

  const amb = await open.execute({ workspace: "demo", task: "修一下" }, exec);
  assert.equal(amb.ok, false);
  assert.equal(amb.reason, "ambiguous");
  assert.equal(amb.candidates.length, 2);
  assert.equal(fx.sessions.length, 0);

  const missing = await open.execute({ workspace: "不存在", task: "x" }, exec);
  assert.equal(missing.reason, "not_registered");
  const tooLong = await open.execute({ workspace: "demo-app", task: "x".repeat(4001) }, exec);
  assert.equal(tooLong.reason, "too_long");

  const value = await open.execute({ workspace: "demo-app", task: "修一下登录页" }, exec);
  assert.equal(value.ok, true);
  assert.equal(value.session_id, "sess-1");
  assert.equal(value.workspace.id, "ws-2");
  assert.equal(value.cross_workspace, true);
  assert.equal(value.delivery, "wake");
  assert.equal(value.adoption_mode, "auto");
  assert.equal(value.campaign_id, "camp-1");
  assert.deepEqual(value.warnings, ["adopted_default_semantics"], "未显式声明语义时按只读缺省纳管并 warning");
  assert.deepEqual(fx.order, ["attach", "steer"], "自动纳管必须先于任务投递");
  assert.equal(fx.attachCalls.length, 1);
  assert.equal(fx.attachCalls[0].request.sessionId, "sess-1");
  assert.equal(fx.attachCalls[0].request.mode, "auto");
  assert.equal(fx.attachCalls[0].request.risk, "r1");
  assert.equal(fx.attachCalls[0].request.writeMode, "readOnly");
  assert.equal(fx.attachCalls[0].actor.principalId, "agent:caller-9");
  assert.match(open.output.render({}, value)[0].text, /已自动纳管 camp-1/);
  assert.equal(fx.steered.length, 1);
  const msg = fx.steered[0].message;
  assert.equal(msg.role, "user");
  assert.equal(msg.source.kind, "agent-message");
  assert.equal(msg.source.senderSessionId, "caller-9");
  const text = msg.content[0].text;
  assert.match(text, /【跨工作区任务】来自 DSH 会话 caller-9/);
  assert.match(text, /工作区：demo-app（\/home\/user\/demo-app）/);
  assert.match(text, /只改这个工作区/);
  assert.match(text, /修一下登录页/);
  assert.match(open.output.render({}, value)[0].text, /已开任务会话 sess-1：demo-app/);

  const auditFile = path.join(dir, "logs", "workspace.jsonl");
  const lines = fs.readFileSync(auditFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 4, "歧义/未登记/超长/成功 各一条审计");
  assert.equal(lines.at(-1).ok, true);
  assert.equal(lines.at(-1).target_session_id, "sess-1");
  assert.equal(lines.at(-1).cross_workspace, true);
  assert.equal(lines.at(-1).chars, "修一下登录页".length);
  assert.equal(lines.at(-1).campaign_id, "camp-1");

  // 限流：同一 sender 10 分钟内最多尝试 5 次 cluster_workspace_open（解析失败也计次：此前已用 3 次）
  for (const label of ["第二个", "第三个"]) {
    const okAgain = await open.execute({ workspace: "demo-app", task: label }, exec);
    assert.equal(okAgain.ok, true, label);
    assert.equal(okAgain.delivery, "wake");
  }
  const limited = await open.execute({ workspace: "demo-app", task: "第六次" }, exec);
  assert.equal(limited.reason, "rate_limited");
  assert.equal(fx.sessions.length, 3);
  // 另一个 sender 不受影响
  const other = await open.execute({ workspace: "demo-app", task: "别人的" }, { agent: { id: "caller-10", session: { header: { cwd: "/home/user/example-workspace" } } } });
  assert.equal(other.ok, true);
});

test("cluster_workspace_open：host 服务不可用时返回 host_unavailable；steer 失败返回 deliver_failed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-tools-"));
  const [list, open] = createWorkspaceToolDefinitions({ ctx: { get: () => undefined }, stateDir: dir, engine: null });
  const exec = { agent: { id: "caller-1" } };
  assert.equal((await list.execute({}, exec)).reason, "host_unavailable");
  assert.equal((await open.execute({ workspace: "demo-app", task: "x" }, exec)).reason, "host_unavailable");

  const ctx = {
    get: (name) => name === "workspaceRegistry" ? registryFromViews(ROWS) :
      name === "sessionController" ? {
        async create() {
          return { sessionId: "sess-x", agent: { id: "sess-x", status: "idle", steer() { throw new Error("steer refused"); } } };
        },
      } : undefined,
  };
  const [, open2] = createWorkspaceToolDefinitions({
    ctx, stateDir: dir,
    engine: { async attachSession() { return { ok: true, campaignId: "camp-x", nodeId: "u1", mode: "auto", warnings: [] }; } },
  });
  const failed = await open2.execute({ workspace: "demo-app", task: "x" }, { agent: { id: "caller-2" } });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "deliver_failed");
  assert.equal(failed.target_session_id, "sess-x");
  assert.match(open2.output.render({}, failed)[0].text, /没开：steer refused/);
});

test("cluster_workspace_open：自动纳管失败就不投递任务；显式语义不再加缺省 warning", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-tools-"));
  const fx = hostFixture({ attachFailure: { ok: false, code: "attach_unsupported_mode", status: 422, error: "r2/r3 且会话已开始动作", fixHints: ["改用 cluster_run"] } });
  const defs = createWorkspaceToolDefinitions({ ctx: fx.ctx, stateDir: dir, engine: fx.engine });
  const open = defs.find((d) => d.name === "cluster_workspace_open");
  const exec = { agent: { id: "caller-9", session: { header: { cwd: "/home/user/example-workspace" } } } };

  const failed = await open.execute({ workspace: "demo-app", task: "改一下" }, exec);
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "attach_failed");
  assert.equal(failed.adopt_code, "attach_unsupported_mode");
  assert.equal(failed.detail, "r2/r3 且会话已开始动作");
  assert.equal(failed.target_session_id, "sess-1");
  assert.deepEqual(failed.fixHints, ["改用 cluster_run"]);
  assert.deepEqual(fx.order, ["attach"], "纳管失败后不得投递");
  assert.equal(fx.steered.length, 0);
  assert.match(open.output.render({}, failed)[0].text, /没开：r2\/r3 且会话已开始动作/);

  const fx2 = hostFixture();
  const defs2 = createWorkspaceToolDefinitions({ ctx: fx2.ctx, stateDir: dir, engine: fx2.engine });
  const open2 = defs2.find((d) => d.name === "cluster_workspace_open");
  const ok = await open2.execute({
    workspace: "demo-app", task: "写文件", risk: "r1", writeMode: "partitioned", stage: "S2", objective: "写一个索引",
  }, exec);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.warnings, []);
  assert.equal(fx2.attachCalls[0].request.writeMode, "partitioned");
  assert.equal(fx2.attachCalls[0].request.stage, "S2");
  assert.equal(fx2.attachCalls[0].request.objective, "写一个索引");
  assert.equal(fx2.attachCalls[0].request.sessionId, "sess-1");
});

test("cluster_message：向已存在会话投递；不存在 / 限流 / host 不可用", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-tools-"));
  const fx = hostFixture();
  const sent = [];
  fx.ctx.get = ((orig) => (name) => name === "sessionController" ? {
    ...orig(name),
    async resolveAgent(sessionId) {
      if (sessionId !== "sess-target") return { error: "not_found" };
      return { agent: { id: sessionId, status: "running", steer(message) { sent.push(message); } } };
    },
  } : orig(name))(fx.ctx.get);
  const defs = createWorkspaceToolDefinitions({ ctx: fx.ctx, stateDir: dir, engine: fx.engine });
  const tool = defs.find((d) => d.name === "cluster_message");
  const exec = { agent: { id: "caller-9" } };

  const ok = await tool.execute({ sessionId: "sess-target", text: "提醒一下：验收标准是 3 项" }, exec);
  assert.equal(ok.ok, true);
  assert.equal(ok.session_id, "sess-target");
  assert.equal(ok.delivery, "steer");
  assert.equal(ok.chars, 14);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].source.kind, "agent-message");
  assert.equal(sent[0].source.senderSessionId, "caller-9");
  assert.equal(sent[0].content[0].text, "提醒一下：验收标准是 3 项");
  assert.match(tool.output.render({}, ok)[0].text, /已发给会话 sess-target/);

  const missing = await tool.execute({ sessionId: "sess-nope", text: "x" }, exec);
  assert.equal(missing.reason, "session_not_found");
  assert.match(tool.output.render({}, missing)[0].text, /没发出：本机没有这个会话 id/);

  const tooLong = await tool.execute({ sessionId: "sess-target", text: "x".repeat(4001) }, exec);
  assert.equal(tooLong.reason, "too_long");
  assert.equal((await tool.execute({}, exec)).reason, "bad_request");

  for (let i = 0; i < 18; i += 1) {
    assert.equal((await tool.execute({ sessionId: "sess-target", text: `第 ${i + 2} 条` }, exec)).ok, true);
  }
  assert.equal((await tool.execute({ sessionId: "sess-target", text: "超限" }, exec)).reason, "rate_limited");

  const [, , noHost] = createWorkspaceToolDefinitions({ ctx: { get: () => undefined }, stateDir: dir, engine: fx.engine });
  assert.equal((await noHost.execute({ sessionId: "x", text: "y" }, { agent: { id: "caller-1" } })).reason, "host_unavailable");
});
