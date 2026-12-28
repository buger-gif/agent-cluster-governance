#!/usr/bin/env node
// W68-hardening 真实隔离宿主探针（只碰临时 DSH_HOME，不读主 profile、不装主 desktop）。
//
// 用法：
//   node dsh-plugin/scripts/probe_w68_team.mjs [boot|subagent]
//
// 环境变量：
//   DSH_CLI        可选：DSH CLI 绝对路径；默认 ~/.dsh/runtime/node_modules/.bin/dsh
//   DEEPSEEK_API_KEY 仅 subagent 模式需要；只从当前调用环境继承，探针本身不读取任何 profile/凭据文件。
//   DSH_PROBE_TIMEOUT_MS 可选：headless 运行超时，默认 boot=60000 / subagent=180000。
//   DSH_PROBE_KEEP=0 可选：跑完删除临时 DSH_HOME（默认保留并打印路径供核查）。
//
// boot 模式：建 mkdtemp 临时 DSH_HOME → `dsh plugin --profile headless add <本 worktree 插件>` →
//   `dsh headless --json "reply ok"`。断言：真实宿主产出 session 事件且进入 turn_start；
//   分类 model 结果：ok / missing_credential（无环境凭据时属预期，仍证明插件在隔离真实宿主可装载启动）。
// subagent 模式：要求调用环境已导出 DEEPSEEK_API_KEY。让隔离 headless 用原生 subagent 工具起两个成员；
//   结束后解压隔离 DSH_HOME/sessions 下 *.zstd（Node zlib.zstdDecompressSync），核对持久层真实事实：
//   ① 子会话持久 header.parentSession 非空，且父会话 subagent/catalog 的 childId 与子会话 id 对应；
//   ② 成员会话持久 assistant/message.usage 有 inputTokens/outputTokens（真实用量可归集）。
//   注意：DSH 0.2.1-rc.5 的 subagent/start|end 只走内存 ctx.events，不落 session log；旧口径要求
//   persisted subagent/start|end 是错误假设，已删除。本探针不替代插件团队归属验证：真实 emitter 只传
//   info（无 parentSessionId），修复后的 TeamRegistry/NodeRunner 通过 session/event header/catalog
//   映射归属，由 tests/team.test.js + tests/team-runner.test.js 的 runtime-shaped 回归覆盖；
//   真机受管团队视图仍需在带凭据隔离 run 中采集插件真实观测证据复核。
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { normalizeSessionHeader, evaluateSubagentSessions } from "./probe_w68_session.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(scriptDir, "..");
const mode = process.argv[2] ?? "boot";
const dshCli = process.env.DSH_CLI || path.join(os.homedir(), ".dsh/runtime/node_modules/.bin/dsh");
const timeoutMs = Number(process.env.DSH_PROBE_TIMEOUT_MS || (mode === "subagent" ? 180000 : 60000));

function fail(stage, detail) {
  console.log(JSON.stringify({ mode, status: "failed", stage, detail }, null, 2));
  process.exit(1);
}

if (!fs.existsSync(dshCli)) fail("locate_dsh_cli", `DSH CLI not found: ${dshCli} (set DSH_CLI)`);
if (!["boot", "subagent"].includes(mode)) fail("args", `unknown mode: ${mode} (boot|subagent)`);
if (mode === "subagent" && !process.env.DEEPSEEK_API_KEY) {
  console.log(JSON.stringify({
    mode,
    status: "not_executed",
    reason: "MISSING_CREDENTIAL: export DEEPSEEK_API_KEY (or host-compatible credential env) in the launching environment; the probe never reads main profile credentials",
  }, null, 2));
  process.exit(2);
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-w68-probe-"));
const env = { ...process.env, DSH_HOME: home };

function run(args, runTimeout) {
  const r = spawnSync(dshCli, args, { env, cwd: home, encoding: "utf8", timeout: runTimeout, maxBuffer: 16 * 1024 * 1024 });
  return { status: r.status, signal: r.signal, error: r.error ? String(r.error.message) : null, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

// 1) 把本 worktree 插件装进临时 profile（只改临时 DSH_HOME）。
const install = run(["plugin", "--profile", "headless", "add", pluginDir], 120000);
if (install.status !== 0) fail("plugin_install", { status: install.status, signal: install.signal, error: install.error, stderr: install.stderr.slice(-2000) });
const profilePkgPath = path.join(home, "profiles/headless/package.json");
const profilePkg = fs.existsSync(profilePkgPath) ? fs.readFileSync(profilePkgPath, "utf8") : "";
const pluginLinked = profilePkg.includes("dsh-agent-cluster");

function parseNdjson(text) {
  const events = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { /* non-JSON diagnostics ignored */ }
  }
  return events;
}

function readSessionEvents(homeDir) {
  const sessionsRoot = path.join(homeDir, "sessions");
  const sessions = new Map(); // id -> { file, events }
  if (!fs.existsSync(sessionsRoot)) return sessions;
  const stack = [sessionsRoot];
  while (stack.length) {
    const dir = stack.pop();
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) { stack.push(p); continue; }
      if (!ent.name.endsWith(".jsonl.zstd")) continue;
      let text = "";
      try { text = zlib.zstdDecompressSync(fs.readFileSync(p)).toString("utf8"); } catch { continue; }
      const events = parseNdjson(text);
      // DSH 0.2.1-rc.5 的 session header 是 v4：id/parentSession/delegationDepth 在事件顶层；
      // 旧形状把字段放在 header.data。normalizeSessionHeader 两种都兼容（顶层优先）。
      const header = normalizeSessionHeader(events.find((e) => e && e.type === "session"));
      const id = header?.id ?? path.basename(path.dirname(p));
      sessions.set(id, { file: p, events, header });
    }
  }
  return sessions;
}

function finish(result) {
  if (process.env.DSH_PROBE_KEEP === "0") fs.rmSync(home, { recursive: true, force: true });
  else result.isolatedHome = home;
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.status === "passed" ? 0 : 1);
}

if (mode === "boot") {
  // 2) 真实隔离 headless 启动（不带外部凭据时预期在 LLM 调用处报 MISSING_CREDENTIAL，但插件已装载、turn 已开始）。
  const r = run(["headless", "--json", "reply ok"], timeoutMs);
  const events = parseNdjson(r.stdout);
  const session = events.find((e) => e.type === "session");
  const turnStarted = events.some((e) => e.type === "status" && e.phase === "turn_start");
  const final = events.find((e) => e.type === "final");
  const errorEvent = events.find((e) => e.type === "status" && e.phase === "turn_end" && e.reason?.kind === "error");
  const errMsg = errorEvent?.reason?.error?.message ?? "";
  const modelOk = r.status === 0 && !errorEvent && typeof final?.text === "string";
  const credentialMissing = /MISSING_CREDENTIAL|no API key for provider route/.test(errMsg + "\n" + r.stderr);
  const passed = pluginLinked && Boolean(session?.sessionId) && turnStarted && (modelOk || credentialMissing);
  finish({
    mode,
    status: passed ? "passed" : "failed",
    isolatedHome: home,
    dshCli,
    pluginDir,
    pluginLinked,
    sessionId: session?.sessionId ?? null,
    turnStarted,
    modelOutcome: modelOk ? "ok" : credentialMissing ? "missing_credential" : "error",
    hostExitCode: r.status,
    hostSignal: r.signal,
    errorKind: errorEvent?.reason?.error?.code ?? null,
    errorMessage: errMsg || null,
    events: events.map((e) => e.type === "status" ? `status:${e.phase}` : e.type),
    note: credentialMissing
      ? "真实隔离宿主已装载插件并进入 turn_start；当前调用环境无模型凭据，未触发真实模型调用/子代理事件。"
      : modelOk ? "真实隔离宿主完成一次模型回合。" : "见 hostExitCode/errorMessage。",
  });
}

// subagent 模式：真实原生 subagent 工具起两个成员。
const prompt = [
  "只使用原生 subagent 工具（不要用其他工具，不要读写文件）：并行启动两个子代理。",
  "第一个子代理的任务：只回复一行 member-one。第二个子代理的任务：只回复一行 member-two。",
  "等两个子代理都完成并返回后，回复一行：subagents-done: member-one member-two。",
].join("\n");
const runResult = run(["headless", "--json", prompt], timeoutMs);
const outEvents = parseNdjson(runResult.stdout);
const final = outEvents.find((e) => e.type === "final");
const sessions = readSessionEvents(home);
const { starts, ends, childSessions, catalogByParent, usageBySession, usageSamples, checks } =
  evaluateSubagentSessions(sessions, { hostTurnCompleted: runResult.status === 0 && Boolean(final) });
finish({
  mode,
  status: Object.values(checks).every(Boolean) ? "passed" : "failed",
  isolatedHome: home,
  dshCli,
  pluginDir,
  pluginLinked,
  hostExitCode: runResult.status,
  hostSignal: runResult.signal,
  finalText: final?.text ?? null,
  stderrTail: runResult.stderr.slice(-1000),
  checks,
  childSessions,
  catalogChildren: [...catalogByParent.entries()].map(([parentSessionId, ids]) => ({ parentSessionId, childIds: [...ids] })),
  starts: starts.map((s) => ({ id: s.id ?? null, parentSessionId: s.parentSessionId ?? null, provider: s.provider ?? null, local: s.local ?? null })),
  ends: ends.map((e) => ({ id: e.id ?? null, runId: e.runId ?? null, parentSessionId: e.parentSessionId ?? null, stopReason: e.stopReason ?? null })),
  sessionsObserved: [...sessions.keys()],
  memberSessionsPersisted: childSessions.map((child) => child.sessionId),
  memberUsageBySession: Object.fromEntries(usageBySession),
  usageSamples,
  persistedLifecycleEdges: {
    starts: starts.length,
    ends: ends.length,
    expected: "memory_only",
    note: "DSH 0.2.1-rc.5 的 subagent/start|end 不落 session log；0 条是真实形状，不是失败。",
  },
  note: "只验证持久层真实 header/catalog/usage；不把本探针通过当作受管团队归属通过。团队归属由 runtime-shaped 单测证明，真机团队视图需重跑隔离 run 并采集插件真实观测证据。",
});
