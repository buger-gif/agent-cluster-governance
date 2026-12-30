#!/usr/bin/env node
/**
 * bench-workbench-first-screen.mjs — 首屏瘦身实测（/api/state vs /api/workbench vs /api/workbench/seat）。
 *
 * 只读测量，不写文件/账本，不打印 token。用本机 DSH 隔离实例的插件基址 + 现有短时 token：
 *   node scripts/bench-workbench-first-screen.mjs \
 *     --base http://127.0.0.1:<port>/plugins/agent-cluster \
 *     --mode workbench --token-file <token文件> --requests 5 \
 *     --out /tmp/bench-workbench.json --compare /tmp/bench-state-before.json
 *
 * 输出：HTTP 状态分布、响应字节数（min/median/p95/max）、耗时（min/median/p95/max，ms）、
 * 项目卡数、同名重复项目数、workbench 必备字段/禁止重字段、计数一致性检查。
 * 退出码：0=所有请求与契约检查通过；1=请求/契约失败；2=参数错误。
 * 安全：仅允许回环 http(s) 基址（token 不会发往远端）；token 只从 --token-file 读入，
 * 自动带 x-agent-cluster-token 请求头与同源 Origin 头，绝不出现在 stdout/--out/compare。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const TOKEN_HEADER = "x-agent-cluster-token";
const MODES = ["state", "workbench", "seat"];
const BENCH_VERSION = 1;

const ENDPOINTS = {
  state: "/api/state?scope=all",
  workbench: "/api/workbench",
  seat: "/api/workbench/seat",
};

const LEAN_TOP_REQUIRED = [
  "ok", "version", "route", "generatedAt", "workbench", "hiddenProjects", "uiHiddenCorrupt",
  "projectOwners", "values", "standingRules", "runtime", "seat", "includeArchived",
];
const LEAN_TOP_FORBIDDEN = [
  "campaigns", "workCards", "tasks", "projects", "ledger", "ledgerTotal", "ledgerLimit", "duty",
  "decisionDesk", "queue", "supervisors", "archivedSupervisors", "hiddenWorkspaces",
  "counts", "attention", "usage", "activeTotal", "archivedCount",
];
const LEAN_WB_REQUIRED = ["version", "generatedAt", "projects", "counts", "sources"];
const LEAN_WB_FORBIDDEN = ["workCards", "tasks"];
const SUMMARY_PROJECT_REQUIRED = [
  "id", "name", "summary", "owner", "northStars", "northStar", "stage", "goal", "funnel", "outcomeMetrics",
];
const SUMMARY_PROJECT_FORBIDDEN = [
  "allWork", "activeWork", "activeWorkCount", "allWorkCount", "humanDecisions", "teams", "counts",
  "doneWhen", "finalResult", "reports", "latestEvidence", "nextAction", "projectCapacity",
];
const SEAT_TOP_REQUIRED = ["ok", "version", "route", "generatedAt", "seat"];
const SEAT_FIELDS_REQUIRED = ["attention", "running", "campaigns"];

function hasOwn(value, key) {
  return Boolean(value) && Object.prototype.hasOwnProperty.call(value, key);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function round(value, digits) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** 最近秩（nearest-rank）统计；输入空返回空值。 */
export function stats(values) {
  const list = (Array.isArray(values) ? values : []).filter((value) => typeof value === "number" && Number.isFinite(value));
  if (!list.length) return { min: null, max: null, median: null, p95: null };
  const sorted = list.slice().sort((a, b) => a - b);
  const middle = sorted.length % 2
    ? sorted[(sorted.length - 1) / 2]
    : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const p95Index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return {
    min: round(sorted[0], 3),
    max: round(sorted[sorted.length - 1], 3),
    median: round(middle, 3),
    p95: round(sorted[p95Index], 3),
  };
}

function check(list, id, ok, detail) {
  const item = { id, ok: Boolean(ok) };
  if (detail !== undefined) item.detail = String(detail);
  list.push(item);
  return Boolean(ok);
}

function duplicateNameCount(projects) {
  const counts = new Map();
  for (const project of projects) {
    if (!isPlainObject(project)) continue;
    const name = typeof project.name === "string" && project.name.trim() ? project.name.trim() : "";
    if (!name) continue;
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  let duplicateNameGroups = 0;
  let duplicateProjectNames = 0;
  for (const count of counts.values()) {
    if (count > 1) {
      duplicateNameGroups += 1;
      duplicateProjectNames += count - 1;
    }
  }
  return { duplicateNameGroups, duplicateProjectNames };
}

function requiredKeysCheck(checks, id, value, required) {
  if (!isPlainObject(value)) return check(checks, id, false, "不是对象");
  const missing = required.filter((key) => !hasOwn(value, key));
  return check(checks, id, missing.length === 0, missing.length ? ("缺少 " + missing.join(",")) : "齐全");
}

function forbiddenKeysCheck(checks, id, value, forbidden) {
  if (!isPlainObject(value)) return check(checks, id, false, "不是对象");
  const present = forbidden.filter((key) => hasOwn(value, key));
  return check(checks, id, present.length === 0, present.length ? ("不应出现 " + present.join(",")) : "未携带重字段");
}

function inspectLeanProjection(checks, wb, { summaryProject }) {
  const available = requiredKeysCheck(checks, "workbench.required", wb, summaryProject ? LEAN_WB_REQUIRED : ["version", "generatedAt", "projects", "counts", "sources", "workCards", "tasks"]);
  let projects = [];
  if (available) {
    if (summaryProject) forbiddenKeysCheck(checks, "workbench.noHeavyKeys", wb, LEAN_WB_FORBIDDEN);
    check(checks, "workbench.projectsArray", Array.isArray(wb.projects), Array.isArray(wb.projects) ? undefined : "projects 不是数组");
    projects = Array.isArray(wb.projects) ? wb.projects : [];
    const counts = wb.counts;
    if (isPlainObject(counts)) {
      const projectsCountOk = Number.isInteger(counts.projects) && counts.projects === projects.length;
      check(checks, "counts.projectsMatches", projectsCountOk,
        "counts.projects=" + String(counts.projects) + " projects.length=" + projects.length);
      if (!summaryProject && Array.isArray(wb.workCards) && Number.isInteger(counts.total)) {
        check(checks, "counts.totalMatchesWorkCards", counts.total === wb.workCards.length,
          "counts.total=" + counts.total + " workCards.length=" + wb.workCards.length);
      }
    } else {
      check(checks, "workbench.countsObject", false, "counts 不是对象");
    }
    if (summaryProject) {
      const missingSummary = new Set();
      const heavyFields = new Set();
      const badTypes = [];
      projects.forEach((project, index) => {
        if (!isPlainObject(project)) {
          badTypes.push("project[" + index + "]:不是对象");
          return;
        }
        const label = String(project.id || ("#" + index));
        SUMMARY_PROJECT_REQUIRED.forEach((key) => { if (!hasOwn(project, key)) missingSummary.add(key); });
        SUMMARY_PROJECT_FORBIDDEN.forEach((key) => { if (hasOwn(project, key)) heavyFields.add(key); });
        if (project.summary !== true) badTypes.push(label + ":summary");
        if (typeof project.id !== "string" || !project.id) badTypes.push(label + ":id");
        if (project.owner !== null && !isPlainObject(project.owner)) badTypes.push(label + ":owner");
        if (!Array.isArray(project.northStars) || project.northStars.length > 5) badTypes.push(label + ":northStars");
        if (project.northStar !== null && !isPlainObject(project.northStar)) badTypes.push(label + ":northStar");
        if (project.stage !== null && typeof project.stage !== "string") badTypes.push(label + ":stage");
        if (project.goal !== null && typeof project.goal !== "string") badTypes.push(label + ":goal");
        if (project.funnel !== null && !isPlainObject(project.funnel)) badTypes.push(label + ":funnel");
        if (!Array.isArray(project.outcomeMetrics) || project.outcomeMetrics.length > 3) badTypes.push(label + ":outcomeMetrics");
      });
      check(checks, "summaryProjects.requiredFields", missingSummary.size === 0, missingSummary.size ? ("缺少 " + [...missingSummary].join(",")) : "齐全");
      check(checks, "summaryProjects.noHeavyFields", heavyFields.size === 0, heavyFields.size ? ("出现 " + [...heavyFields].join(",")) : "未携带重字段");
      check(checks, "summaryProjects.fieldTypes", badTypes.length === 0, badTypes.length ? badTypes.slice(0, 12).join(";") : "类型正确");
      check(checks, "summaryProjects.allSummaries", projects.every((project) => isPlainObject(project) && project.summary === true), "所有项目必须 summary:true");
    }
  }
  return projects;
}

/**
 * 对一次响应体做契约/计数检查；返回可直接写入报告的结果与逐项 checks。
 * 不修改输入，不输出业务正文（只输出计数/字段名）。
 */
export function inspectPayload(mode, rawText, bytes) {
  const checks = [];
  const result = {
    mode,
    json: false,
    ok: false,
    bytes: Number.isFinite(bytes) ? bytes : Buffer.byteLength(String(rawText || ""), "utf8"),
    projectCount: null,
    duplicateProjectNames: null,
    duplicateNameGroups: null,
    checks,
  };
  let data;
  try {
    data = JSON.parse(String(rawText || ""));
    result.json = true;
  } catch (error) {
    check(checks, "json.parse", false, error && error.message ? error.message : "响应不是合法 JSON");
    return result;
  }
  check(checks, "json.object", isPlainObject(data), isPlainObject(data) ? "响应是对象" : "响应不是对象");
  if (isPlainObject(data)) {
    result.ok = data.ok === true;
    check(checks, "payload.ok", data.ok === true, "ok=" + String(data.ok));
  }
  if (mode === "state") {
    if (isPlainObject(data)) {
      check(checks, "state.campaignsArray", Array.isArray(data.campaigns), Array.isArray(data.campaigns) ? undefined : "campaigns 不是数组");
      let projects = [];
      if (isPlainObject(data.workbench)) {
        check(checks, "state.workbenchProjection", true, "workbench 存在");
        projects = inspectLeanProjection(checks, data.workbench, { summaryProject: false });
      } else {
        check(checks, "state.workbenchProjection", false, "workbench 不是对象");
      }
      if (Array.isArray(data.projects) && Array.isArray(data.workbench?.projects)) {
        check(checks, "state.projectsProjectionSync", data.projects.length === data.workbench.projects.length,
          "data.projects=" + data.projects.length + " workbench.projects=" + data.workbench.projects.length);
      }
      result.projectCount = projects.length;
      const dup = duplicateNameCount(projects);
      result.duplicateProjectNames = dup.duplicateProjectNames;
      result.duplicateNameGroups = dup.duplicateNameGroups;
    }
  } else if (mode === "workbench") {
    if (isPlainObject(data)) {
      requiredKeysCheck(checks, "lean.topRequired", data, LEAN_TOP_REQUIRED);
      forbiddenKeysCheck(checks, "lean.noHeavyKeys", data, LEAN_TOP_FORBIDDEN);
      let projects = [];
      if (isPlainObject(data.workbench)) {
        projects = inspectLeanProjection(checks, data.workbench, { summaryProject: true });
      } else {
        check(checks, "workbench.object", false, "workbench 不是对象");
      }
      result.projectCount = projects.length;
      const dup = duplicateNameCount(projects);
      result.duplicateProjectNames = dup.duplicateProjectNames;
      result.duplicateNameGroups = dup.duplicateNameGroups;
      if (isPlainObject(data.workbench) && isPlainObject(data.workbench.counts)) {
        const counts = data.workbench.counts;
        result.counts = {
          projects: counts.projects ?? null,
        };
      }
    }
  } else if (mode === "seat") {
    if (isPlainObject(data)) {
      requiredKeysCheck(checks, "seat.topRequired", data, SEAT_TOP_REQUIRED);
      forbiddenKeysCheck(checks, "seat.noHeavyKeys", data, ["campaigns", "workbench", "projects", "ledger", "tasks", "workCards"]);
      if (isPlainObject(data.seat)) {
        requiredKeysCheck(checks, "seat.required", data.seat, SEAT_FIELDS_REQUIRED);
        const bad = SEAT_FIELDS_REQUIRED.filter((key) => !Number.isInteger(data.seat[key]) || data.seat[key] < 0);
        check(checks, "seat.nonNegativeInts", bad.length === 0, bad.length ? ("非法字段 " + bad.join(",")) : "均为非负整数");
        result.seat = {
          attention: data.seat.attention ?? null,
          running: data.seat.running ?? null,
          campaigns: data.seat.campaigns ?? null,
        };
      } else {
        check(checks, "seat.object", false, "seat 不是对象");
      }
    }
  }
  result.shapeOk = checks.every((item) => item.ok);
  return result;
}

function normalizeBase(raw) {
  let base;
  try {
    base = new URL(String(raw));
  } catch (error) {
    throw new Error("--base 不是合法 URL");
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") throw new Error("--base 必须是 http(s) URL");
  if (base.username || base.password) throw new Error("--base 不应包含用户名/口令（token 走 --token-file）");
  const host = base.hostname.toLowerCase();
  const loopback = host === "localhost" || host === "::1" || host === "[::1]" || host.startsWith("127.");
  if (!loopback) throw new Error("--base 只允许回环地址（避免把 token 发往非本机）");
  let pathname = base.pathname.replace(/\/+$/, "");
  if (/\/api$/.test(pathname)) pathname = pathname.slice(0, -4);
  base.pathname = pathname || "";
  base.search = "";
  base.hash = "";
  return base;
}

function endpointFor(base, mode) {
  const target = new URL(base.href);
  const extra = ENDPOINTS[mode];
  const [pathPart, query] = extra.split("?");
  target.pathname = (base.pathname.replace(/\/+$/, "") + pathPart) || "/";
  target.search = query ? "?" + query : "";
  return target.href;
}

function sanitizeError(error) {
  const message = error && error.message ? String(error.message) : String(error);
  return message.replace(/x-agent-cluster-token[:=]\s*\S+/ig, "x-agent-cluster-token:[redacted]");
}

/**
 * 串行跑 N 次 GET（含 token 头 + Origin），每请求重新计时；写出汇总（不含 token/响应正文）。
 */
export async function runBench(options = {}) {
  const base = options.base instanceof URL ? options.base : normalizeBase(options.base);
  const mode = options.mode;
  if (!MODES.includes(mode)) throw new Error("未知 mode");
  const token = typeof options.token === "string" ? options.token.trim() : "";
  if (!token) throw new Error("token 为空（--token-file 内容必须是非空短时 token）");
  const requests = Number(options.requests === undefined ? 5 : options.requests);
  if (!Number.isInteger(requests) || requests < 1 || requests > 100) throw new Error("--requests 必须是 1..100 的整数");
  const timeoutMs = Number(options.timeoutMs === undefined ? 20000 : options.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 600000) throw new Error("--timeout-ms 必须在 100..600000 之间");
  const fetchImpl = typeof options.fetchImpl === "function" ? options.fetchImpl : globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new Error("当前运行时没有 fetch");
  const endpoint = endpointFor(base, mode);
  const headers = {
    Accept: "application/json",
    [TOKEN_HEADER]: token,
    Origin: base.origin,
    "Cache-Control": "no-store",
  };
  const runs = [];
  for (let index = 0; index < requests; index += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const started = performance.now();
    let status = 0;
    let text = "";
    let bytes = null;
    let errorText = null;
    try {
      const response = await fetchImpl(endpoint, { method: "GET", headers: { ...headers }, signal: controller.signal });
      status = Number(response && response.status) || 0;
      if (response && typeof response.arrayBuffer === "function") {
        const buffer = Buffer.from(await response.arrayBuffer());
        bytes = buffer.length;
        text = buffer.toString("utf8");
      } else if (response && typeof response.text === "function") {
        text = await response.text();
        bytes = Buffer.byteLength(String(text), "utf8");
      }
    } catch (error) {
      errorText = error && error.name === "AbortError" ? "请求超时（" + timeoutMs + "ms）" : sanitizeError(error);
    } finally {
      clearTimeout(timer);
    }
    const ms = performance.now() - started;
    const analysis = status === 200 && errorText === null && text
      ? inspectPayload(mode, text, bytes === null ? undefined : bytes)
      : null;
    runs.push({
      index: index + 1,
      status,
      bytes,
      ms: round(ms, 3),
      error: errorText,
      shapeOk: analysis ? analysis.shapeOk : false,
      checksFailed: analysis ? analysis.checks.filter((item) => !item.ok).map((item) => item.id) : ["request"],
      analysis,
    });
  }
  const successes = runs.filter((run) => run.status === 200 && !run.error && run.analysis);
  const primary = successes.length ? successes[0].analysis : null;
  const checks = [];
  // 每个成功运行的 shape 都必须通过；失败运行也要以 check 形式暴露。
  const failedRunIndexes = runs.filter((run) => run.status !== 200 || run.error || !run.shapeOk).map((run) => run.index);
  check(checks, "requests.allHttp200", runs.every((run) => run.status === 200 && !run.error),
    failedRunIndexes.length ? ("失败请求序号 " + failedRunIndexes.join(",")) : "全部 200");
  check(checks, "requests.allJson", runs.every((run) => run.analysis && run.analysis.json), "全部为 JSON");
  if (primary) check(checks, "shape.checks", runs.every((run) => !run.analysis || run.analysis.shapeOk),
    failedRunIndexes.length ? ("失败请求序号 " + failedRunIndexes.join(",")) : "全部契约检查通过");
  const statusCounts = {};
  for (const run of runs) statusCounts[String(run.status)] = (statusCounts[String(run.status)] || 0) + 1;
  const bytesStats = stats(runs.map((run) => run.bytes));
  const result = {
    bench: "workbench-first-screen",
    benchVersion: BENCH_VERSION,
    generatedAt: new Date().toISOString(),
    mode,
    endpoint,
    base: base.href,
    requests,
    statuses: statusCounts,
    bytes: bytesStats,
    latencyMs: stats(runs.map((run) => run.ms)),
    projectCount: primary ? primary.projectCount : null,
    duplicateProjectNames: primary ? primary.duplicateProjectNames : null,
    duplicateNameGroups: primary ? primary.duplicateNameGroups : null,
    counts: primary && primary.counts ? primary.counts : null,
    seat: primary && primary.seat ? primary.seat : null,
    workbenchFields: primary
      ? {
          missing: primary.checks.filter((item) => /Required/.test(item.id) && !item.ok).map((item) => item.detail),
          heavyPresent: primary.checks.filter((item) => /noHeavyKeys/.test(item.id) && !item.ok).map((item) => item.detail),
        }
      : null,
    shapeChecks: primary ? primary.checks : [],
    checks,
    runs: runs.map((run) => ({
      index: run.index, status: run.status, bytes: run.bytes, ms: run.ms,
      error: run.error, shapeOk: run.shapeOk, checksFailed: run.checksFailed,
    })),
  };
  result.ok = checks.every((item) => item.ok);
  return result;
}

/** 基线既可是本脚本结果 JSON，也可是旧的原始响应 JSON。 */
export function compareToBaseline(current, baselineBuffer) {
  const buffer = Buffer.isBuffer(baselineBuffer) ? baselineBuffer : Buffer.from(String(baselineBuffer || ""), "utf8");
  let parsed = null;
  try { parsed = JSON.parse(buffer.toString("utf8")); } catch { parsed = null; }
  const looksLikeResult = isPlainObject(parsed) && isPlainObject(parsed.bytes)
    && (typeof parsed.bytes.median === "number" || parsed.bytes.median === null)
    && typeof parsed.mode === "string";
  const baseline = looksLikeResult
    ? {
        kind: "bench-result",
        mode: parsed.mode || null,
        bytesMedian: typeof parsed.bytes.median === "number" ? parsed.bytes.median : null,
        latencyMedian: isPlainObject(parsed.latencyMs) && typeof parsed.latencyMs.median === "number" ? parsed.latencyMs.median : null,
        projectCount: Number.isInteger(parsed.projectCount) ? parsed.projectCount : null,
      }
    : {
        kind: "raw-payload",
        mode: null,
        bytesMedian: buffer.length,
        latencyMedian: null,
        projectCount: null,
      };
  const currentBytes = isPlainObject(current.bytes) ? current.bytes.median : null;
  const currentLatency = isPlainObject(current.latencyMs) ? current.latencyMs.median : null;
  const byteDelta = typeof currentBytes === "number" && typeof baseline.bytesMedian === "number" ? currentBytes - baseline.bytesMedian : null;
  const bytePct = typeof byteDelta === "number" && baseline.bytesMedian > 0 ? round((byteDelta / baseline.bytesMedian) * 100, 2) : null;
  const latencyDelta = typeof currentLatency === "number" && typeof baseline.latencyMedian === "number" ? currentLatency - baseline.latencyMedian : null;
  const latencyPct = typeof latencyDelta === "number" && baseline.latencyMedian > 0 ? round((latencyDelta / baseline.latencyMedian) * 100, 2) : null;
  return {
    baseline,
    current: {
      kind: "bench-result",
      mode: current.mode || null,
      bytesMedian: currentBytes,
      latencyMedian: currentLatency,
      projectCount: Number.isInteger(current.projectCount) ? current.projectCount : null,
    },
    bytes: { delta: byteDelta, percent: bytePct },
    latencyMs: { delta: latencyDelta, percent: latencyPct },
    note: baseline.kind === "raw-payload"
      ? "基线是原始响应 JSON 文件长度（无耗时/模式信息）；字节差为当前中位数 vs 基线文件字节数。"
      : (baseline.mode && current.mode && baseline.mode !== current.mode ? "基线/当前 mode 不同，字节/耗时仅作跨端点参考。" : undefined),
  };
}

export function parseArgs(argv) {
  const args = {
    base: null, mode: "workbench", tokenFile: null, requests: 5, out: null, compare: null,
    timeoutMs: 20000, selfTest: false, help: false,
  };
  const list = Array.from(argv || []);
  for (let i = 0; i < list.length; i += 1) {
    const arg = list[i];
    const next = () => {
      i += 1;
      if (i >= list.length) throw new Error(arg + " 缺少参数值");
      return list[i];
    };
    if (arg === "--base") args.base = next();
    else if (arg === "--mode") args.mode = next();
    else if (arg === "--token-file") args.tokenFile = next();
    else if (arg === "--requests") args.requests = Number(next());
    else if (arg === "--out") args.out = next();
    else if (arg === "--compare") args.compare = next();
    else if (arg === "--timeout-ms") args.timeoutMs = Number(next());
    else if (arg === "--self-test") args.selfTest = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error("未知参数：" + arg);
  }
  if (!args.help && !args.selfTest) {
    if (!args.base) throw new Error("缺少 --base");
    if (!args.tokenFile) throw new Error("缺少 --token-file（不要用命令行明文传 token）");
    if (!MODES.includes(args.mode)) throw new Error("--mode 必须是 state|workbench|seat");
    if (!Number.isInteger(args.requests) || args.requests < 1 || args.requests > 100) throw new Error("--requests 必须是 1..100 的整数");
    if (!Number.isFinite(args.timeoutMs) || args.timeoutMs < 100 || args.timeoutMs > 600000) throw new Error("--timeout-ms 必须在 100..600000 之间");
  }
  return args;
}

export function usageText() {
  return [
    "用法：node scripts/bench-workbench-first-screen.mjs --base <插件URL> --mode state|workbench|seat --token-file <文件> [--requests N] [--out <json>] [--compare <基线文件>] [--timeout-ms N]",
    "  例：node scripts/bench-workbench-first-screen.mjs --base http://127.0.0.1:59365/plugins/agent-cluster --mode workbench --token-file /tmp/token --requests 5 --out /tmp/bench.json",
    "  --self-test  不发请求、不需要 token，只验证解析/检查/对比逻辑",
  ].join("\n");
}

/** 离线自检（不发请求）。 */
export async function selfTest() {
  const leanProject = (id, name, extra = {}) => ({
    id, workspaceId: "ws-1", workspacePath: "/proj/a", name, summary: true,
    goal: "让试点业务达标", stage: null,
    owner: { kind: "session", id: "s-owner", name: "负责人甲", state: "active" },
    northStars: [{ key: "confirmed", label: "样本验证数", value: 17, unit: "个", asOf: null, evidence: null }],
    northStar: { key: "confirmed", label: "样本验证数", value: 17, unit: "个", asOf: null, evidence: null },
    outcomeMetrics: [{ key: "samples", label: "已交付样本", value: 12, unit: "份", asOf: null, evidence: null }],
    funnel: { title: "验证漏斗", asOf: null, stages: [{ key: "candidate", label: "候选", value: 12 }] },
    ...extra,
  });
  const lean = {
    ok: true, version: 1, route: "/plugins/agent-cluster", generatedAt: "2026-12-23T00:00:00.000Z",
    workbench: {
      version: 1, generatedAt: "2026-12-23T00:00:00.000Z",
      projects: [leanProject("project:ws-1", "试点项目甲")],
      counts: { projects: 1 },
      sources: {},
    },
    hiddenProjects: {}, uiHiddenCorrupt: false, projectOwners: null, values: null, standingRules: null,
    runtime: null, seat: { attention: 0, running: 1, campaigns: 1 }, includeArchived: false,
  };
  const leanText = JSON.stringify(lean);
  const good = inspectPayload("workbench", leanText, Buffer.byteLength(leanText));
  assert.equal(good.shapeOk, true, "合法瘦身载荷应通过");
  assert.equal(good.projectCount, 1);
  assert.equal(good.duplicateProjectNames, 0);

  const heavy = JSON.parse(leanText);
  heavy.workbench.projects[0].allWork = [1];
  const heavyResult = inspectPayload("workbench", JSON.stringify(heavy), 0);
  assert.equal(heavyResult.shapeOk, false, "摘要项目携带 allWork 应失败");
  assert.ok(heavyResult.checks.some((item) => item.id === "summaryProjects.noHeavyFields" && !item.ok));

  const duplicate = JSON.parse(leanText);
  duplicate.workbench.projects.push(leanProject("project:ws-2", "试点项目甲"));
  duplicate.workbench.counts.projects = 2;
  const dupResult = inspectPayload("workbench", JSON.stringify(duplicate), 0);
  assert.equal(dupResult.duplicateProjectNames, 1);
  assert.equal(dupResult.shapeOk, true);

  const badTop = JSON.parse(leanText);
  badTop.campaigns = [];
  assert.equal(inspectPayload("workbench", JSON.stringify(badTop), 0).shapeOk, false, "顶层出现 campaigns 应失败");

  const state = {
    ok: true, campaigns: [],
    workbench: {
      version: 1, generatedAt: "x", workCards: [], tasks: [], projects: [],
      counts: { total: 0, active: 0, projects: 0, teams: 0, humanDecisions: 0 }, sources: {},
    },
  };
  assert.equal(inspectPayload("state", JSON.stringify(state), 0).shapeOk, true);
  const seat = { ok: true, version: 1, route: "/p", generatedAt: "x", seat: { attention: 2, running: 1, campaigns: 3 } };
  const seatResult = inspectPayload("seat", JSON.stringify(seat), 0);
  assert.equal(seatResult.shapeOk, true);
  assert.equal(seatResult.seat.attention, 2);
  assert.equal(inspectPayload("seat", JSON.stringify({ ...seat, seat: { attention: 2, running: 1, campaigns: -1 } }), 0).shapeOk, false);
  assert.equal(stats([1, 5, 2, 3]).median, 2.5);
  assert.equal(stats([1, 5, 2, 3]).p95, 5);
  assert.equal(stats([]).median, null);

  // runBench 注入假 fetch：只验证请求头/URL/统计，不发网络。
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(leanText, { status: 200, headers: { "content-type": "application/json" } });
  };
  const ran = await runBench({
    base: "http://127.0.0.1:5999/plugins/agent-cluster",
    mode: "workbench", token: "test-secret-token", requests: 2, fetchImpl: fakeFetch,
  });
  assert.equal(ran.ok, true);
  assert.equal(ran.requests, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "http://127.0.0.1:5999/plugins/agent-cluster/api/workbench");
  assert.equal(calls[0].init.headers[TOKEN_HEADER], "test-secret-token");
  assert.equal(calls[0].init.headers.Origin, "http://127.0.0.1:5999");
  assert.equal(JSON.stringify(ran).includes("test-secret-token"), false, "报告绝不能包含 token");
  const compared = compareToBaseline(ran, Buffer.from("{}"));
  assert.equal(compared.bytes.delta > 0, true);

  return { assertions: 21, projectCount: ran.projectCount };
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error("参数错误：" + error.message);
    console.error(usageText());
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    console.log(usageText());
    return;
  }
  if (args.selfTest) {
    const outcome = await selfTest();
    console.log("bench-workbench-first-screen 离线自检通过（" + outcome.assertions + " 项断言；不发请求）");
    return;
  }
  let token;
  try {
    token = readFileSync(args.tokenFile, "utf8").trim();
  } catch (error) {
    console.error("读取 --token-file 失败：" + (error && error.message ? error.message : error));
    process.exitCode = 2;
    return;
  }
  if (!token) {
    console.error("--token-file 为空");
    process.exitCode = 2;
    return;
  }
  let result;
  try {
    result = await runBench({
      base: args.base, mode: args.mode, token, requests: args.requests, timeoutMs: args.timeoutMs,
    });
  } catch (error) {
    console.error("基准失败：" + sanitizeError(error));
    process.exitCode = 2;
    return;
  }
  if (args.compare) {
    try {
      result.compare = compareToBaseline(result, readFileSync(args.compare));
    } catch (error) {
      console.error("读取 --compare 基线失败：" + (error && error.message ? error.message : error));
      process.exitCode = 2;
      return;
    }
  }
  const output = JSON.stringify(result, null, 2) + "\n";
  if (output.includes(token)) {
    // 理论上不会触发（报告不含请求头/正文）；万一异常错误消息带出 token，拒绝写盘/打印。
    console.error("内部错误：报告内容疑似包含 token，已拒绝输出");
    process.exitCode = 2;
    return;
  }
  if (args.out) {
    try {
      writeFileSync(args.out, output);
    } catch (error) {
      console.error("写入 --out 失败：" + (error && error.message ? error.message : error));
      process.exitCode = 2;
      return;
    }
  }
  const summary = {
    ok: result.ok, mode: result.mode, endpoint: result.endpoint, requests: result.requests,
    statuses: result.statuses, bytes: result.bytes, latencyMs: result.latencyMs,
    projectCount: result.projectCount, duplicateProjectNames: result.duplicateProjectNames,
    checks: result.checks, compare: result.compare || undefined, out: args.out || undefined,
  };
  console.log(JSON.stringify(summary));
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error("基准运行异常：" + sanitizeError(error));
    process.exitCode = 2;
  });
}
