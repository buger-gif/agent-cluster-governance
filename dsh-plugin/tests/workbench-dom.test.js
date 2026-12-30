import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import * as panelModel from "../web/panel-model.js";
import { buildWorkProjection, excludeHiddenProjects } from "../lib/work-projection.js";

const source = readFileSync(new URL("../web/panel.js", import.meta.url), "utf8");

// 最小 DOM stub 复用 panel-source.test.js 的只读 harness 段（FakeElement / createDocument /
// createPanelWindow / bootPanel / mountPanel，本地复制、不改旧测试文件）。
const SELECTOR_TOKEN_RE = /([.#]?)([A-Za-z_][\w-]*)|\[([A-Za-z_][\w-]*)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;

function compileSelector(selector) {
  const checks = [];
  SELECTOR_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = SELECTOR_TOKEN_RE.exec(String(selector)))) {
    if (match[3]) {
      const attr = match[3];
      const expected = match[4] !== undefined ? match[4] : (match[5] !== undefined ? match[5] : match[6]);
      checks.push((el) => {
        const actual = el.getAttribute(attr);
        if (actual === null) return false;
        return expected === undefined || actual === expected;
      });
    } else if (match[1] === ".") {
      const cls = match[2];
      checks.push((el) => String(el.className || "").split(/\s+/).indexOf(cls) >= 0);
    } else if (match[1] === "#") {
      const id = match[2];
      checks.push((el) => el.id === id);
    } else {
      const tag = match[2].toUpperCase();
      checks.push((el) => el.tagName === tag);
    }
  }
  return (el) => !!el && el.nodeType === 1 && checks.every((fn) => fn(el));
}

function walkDom(node, visit) {
  const children = node && node.childNodes ? node.childNodes.slice() : [];
  for (const child of children) {
    visit(child);
    walkDom(child, visit);
  }
}

class FakeElement {
  constructor(tagName, ownerDocument, nodeType) {
    this.nodeType = nodeType || 1;
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.childNodes = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.className = "";
    this.id = "";
    this.style = {};
    this.scrollTop = 0;
    this.value = "";
    this.disabled = false;
    this.listeners = new Map();
    this._text = "";
  }

  get firstChild() {
    return this.childNodes.length ? this.childNodes[0] : null;
  }

  get textContent() {
    return this._text + this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(value) {
    this._text = value === undefined || value === null ? "" : String(value);
    this.childNodes.forEach((child) => { child.parentNode = null; });
    this.childNodes = [];
  }

  appendChild(child) {
    // 与真实 DOM 一致：传入 null 必须抛 TypeError（W9 白屏就是这个错误）。
    if (!child || (child.nodeType !== 1 && child.nodeType !== 11)) {
      throw new TypeError("appendChild: parameter 1 is not of type 'Node'");
    }
    if (child.nodeType === 11) {
      child.childNodes.slice().forEach((grand) => this.appendChild(grand));
      child.childNodes = [];
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild(child) {
    const index = this.childNodes.indexOf(child);
    if (index >= 0) {
      this.childNodes.splice(index, 1);
      child.parentNode = null;
    }
    return child;
  }

  insertBefore(child, reference) {
    const index = reference ? this.childNodes.indexOf(reference) : -1;
    child.parentNode = this;
    if (index < 0) this.childNodes.push(child);
    else this.childNodes.splice(index, 0, child);
    return child;
  }

  setAttribute(name, value) {
    this.attributes.set(String(name), String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }

  removeEventListener(type, handler) {
    const list = this.listeners.get(type);
    if (!list) return;
    const index = list.indexOf(handler);
    if (index >= 0) list.splice(index, 1);
  }

  contains(node) {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
  }

  querySelector(selector) {
    const matches = compileSelector(selector);
    let found = null;
    walkDom(this, (el) => {
      if (!found && el !== this && matches(el)) found = el;
    });
    return found;
  }

  querySelectorAll(selector) {
    const matches = compileSelector(selector);
    const out = [];
    walkDom(this, (el) => {
      if (el !== this && matches(el)) out.push(el);
    });
    return out;
  }

  focus() {}
  blur() {}
  click() {}
  select() {}
  setSelectionRange() {}
}

function createDocument() {
  const doc = {
    nodeType: 9,
    activeElement: null,
    hidden: false,
    documentElement: null,
    head: null,
    body: null,
    createElement(tag) {
      return new FakeElement(tag, doc);
    },
    createElementNS(namespace, tag) {
      const el = new FakeElement(tag, doc);
      el.namespaceURI = namespace;
      return el;
    },
    createDocumentFragment() {
      return new FakeElement("#fragment", doc, 11);
    },
    getElementById(id) {
      let found = null;
      walkDom(doc.documentElement, (el) => {
        if (!found && el.nodeType === 1 && el.id === id) found = el;
      });
      return found;
    },
    addEventListener() {},
    removeEventListener() {},
    execCommand() {
      return false;
    },
  };
  doc.documentElement = new FakeElement("html", doc);
  doc.head = new FakeElement("head", doc);
  doc.documentElement.appendChild(doc.head);
  doc.body = new FakeElement("body", doc);
  doc.documentElement.appendChild(doc.body);
  return doc;
}

function createPanelWindow(options) {
  const opts = options || {};
  const doc = createDocument();
  let timerSeq = 0;
  // W64：假 window 扩成可测 EventTarget：记录监听器、可派发事件；location.hash 可写且变更会触发 hashchange；
  // history 记录调用（pushState/replaceState 应恒为 0）；不实现 popstate 自动派发。
  const listeners = new Map();
  const historyCalls = [];
  let hashValue = "";
  function normalizeHash(v) {
    const s = v === undefined || v === null ? "" : String(v);
    return s && s.charAt(0) !== "#" ? "#" + s : s;
  }
  // W69：路由真源是 location.hash；测试可按初始 hash 直达（如 #/decisions 完整案头、#/org/<群>、#/task/<id>）。
  hashValue = normalizeHash(opts.initialHash || opts.hash || "");
  const win = {
    document: doc,
    navigator: { clipboard: null },
    sessionStorage: {
      getItem() { return null; },
      setItem() {},
      removeItem() {},
    },
    localStorage: {
      getItem() { return null; },
      setItem() {},
      removeItem() {},
    },
    // 面板用 fake 定时器即可：挂载路径只依赖「清空/安排」不依赖真实回调。
    setTimeout(fn, ms) {
      if (opts.realTimers) return setTimeout(fn, ms);
      timerSeq += 1;
      return timerSeq;
    },
    clearTimeout() {},
    setInterval() { timerSeq += 1; return timerSeq; },
    clearInterval() {},
    // 默认挂起：只验证同步渲染骨架。需要跑数据加载的用例通过 opts.fetch 注入。
    fetch: opts.fetch || function () { return new Promise(() => {}); },
    addEventListener(type, fn) {
      if (typeof fn !== "function") return;
      const arr = listeners.get(String(type)) || [];
      arr.push(fn);
      listeners.set(String(type), arr);
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(String(type)) || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
      if (arr.length === 0) listeners.delete(String(type));
    },
    dispatchEvent(event) {
      const ev = typeof event === "string" ? { type: event } : event;
      if (!ev || !ev.type) return true;
      ev.target = ev.target || win;
      ev.currentTarget = win;
      const arr = (listeners.get(String(ev.type)) || []).slice();
      for (const fn of arr) fn.call(win, ev);
      return !ev.defaultPrevented;
    },
  };
  win.location = {
    origin: "http://127.0.0.1:59219",
    get hash() { return hashValue; },
    set hash(v) {
      const next = normalizeHash(v);
      if (next === hashValue) return;
      const prev = hashValue;
      hashValue = next;
      win.dispatchEvent({ type: "hashchange", oldURL: "http://127.0.0.1:59219/" + prev, newURL: "http://127.0.0.1:59219/" + next });
    },
  };
  win.history = {
    length: 1,
    state: null,
    pushState() { historyCalls.push("pushState"); },
    replaceState() { historyCalls.push("replaceState"); },
    back() {},
    forward() {},
    go() {},
  };
  win.__listenerTypes = function () { return Array.from(listeners.keys()); };
  win.__historyCalls = historyCalls;
  if (opts.inject !== false) {
    win.AGENT_CLUSTER_API = "/plugins/agent-cluster";
    win.AGENT_CLUSTER_TOKEN = "test-token";
  }
  return win;
}

function bootPanel(options) {
  const opts = options || {};
  const panelCode = opts.source || source;
  const win = createPanelWindow(opts);
  // `new Option(...)` 是浏览器全局构造器（面板源码裸用），VM 上下文需补齐同形实现。
  function Option(text, value) {
    const el = win.document.createElement("option");
    el.textContent = text === undefined || text === null ? "" : String(text);
    if (value !== undefined && value !== null) el.value = String(value);
    return el;
  }
  const contextArgs = { window: win, console, Option };
  if (opts.panelModel !== undefined) contextArgs.__AC_PANEL_MODEL = opts.panelModel;
  const context = vm.createContext(contextArgs);
  vm.runInContext(panelCode, context, { filename: "web/panel.js" });
  assert.ok(win.AgentClusterPanel, "面板挂载入口未注册");
  return { doc: win.document, win, panel: win.AgentClusterPanel };
}

function mountPanel(options) {
  const booted = bootPanel(options);
  const container = booted.doc.createElement("div");
  let dispose = null;
  assert.doesNotThrow(() => {
    dispose = booted.panel.mountDock(container, {});
  }, "mountDock/doRender 不应抛错（null 节点回归）");
  const root = container.firstChild;
  assert.ok(root, "没有挂载出 .ac-root");
  return { ...booted, container, root, dispose };
}


async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function clickNode(el) {
  assert.ok(el, "要点击的元素不存在");
  const handlers = (el.listeners && el.listeners.get("click")) || [];
  assert.ok(handlers.length, "元素没有 click 监听器");
  return handlers[0]({ preventDefault() {}, stopPropagation() {}, target: el });
}

function pressNode(el, key) {
  assert.ok(el, "要按键的元素不存在");
  const handlers = (el.listeners && el.listeners.get("keydown")) || [];
  assert.ok(handlers.length, "元素没有 keydown 监听器");
  const event = { key, preventDefault() {}, stopPropagation() {}, target: el };
  handlers[0](event);
  return event;
}

function inputNode(el, value) {
  assert.ok(el, "要输入的元素不存在");
  el.value = value;
  const handlers = (el.listeners && el.listeners.get("input")) || [];
  assert.ok(handlers.length, "输入框没有 input 监听器");
  handlers.forEach((fn) => fn({ target: el }));
}

function stateFetch(payload) {
  const calls = [];
  const fetch = (url) => {
    calls.push(String(url));
    return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(payload)) });
  };
  fetch.calls = calls;
  return fetch;
}

function wbPayload(extraAssignments = []) {
  const projection = buildWorkProjection({
    campaigns: [{
      id: "c-1", status: "running", objective: "交付第一批样本", workspaceId: "ws-1",
      taskEntry: { config: "single", mode: "auto", boundary: { writeScope: ["work/samples"], maxTokens: 5000, maxWallMs: 3000, workerLimit: 0 } },
      reports: [{ id: "cr-1", kind: "progress", text: "项目报告正文 <b>only text</b>", at: "2026-12-22T05:25:00.000Z" }],
      updatedAt: "2026-12-22T05:00:00.000Z",
    }],
    teams: [{
      id: "team-1", workspaceId: "ws-1", name: "样本小组", charter: "负责交付首批样本 <img src=x onerror=alert(1)>", status: "active", maxWorkers: 3,
      leader: { sessionId: "s-leader", name: "组长甲" }, sponsorSessionId: "s-projectOwner", updatedAt: "2026-12-22T05:00:00.000Z",
      assignments: [
        {
          id: "a-1", state: "running", startedAt: "2026-12-22T05:00:00.000Z", endedAt: null,
          summary: null, stopReason: null, goal: "取样二十份", doneWhen: "样本可回读",
          closeout: {
            phase: "reported_waiting_closeout", reason: "final_report_received",
            rounds: 1, maxRounds: 8, waitStartedAt: "2026-12-22T05:26:00.000Z",
            waitDeadlineAt: "2026-12-22T05:36:00.000Z", reportId: "tr-1",
            reportAt: "2026-12-22T05:30:00.000Z", reportEvidenceCount: 1,
          },
        },
        {
          id: "a-2", state: "failed", startedAt: "2026-12-22T04:00:00.000Z",
          endedAt: "2026-12-22T05:20:00.000Z", summary: "追等超时", stopReason: "follow_up_wait_timeout",
          goal: "追等超时样张", doneWhen: "样本可回读",
          closeout: {
            phase: "settled", reason: "follow_up_wait_timeout", settledState: "failed",
            settledAt: "2026-12-22T05:20:00.000Z", reportId: "tr-2", reportEvidenceCount: 1,
            receipt: { deliveryState: "failed", attempts: 2, retryable: true, error: "no_agent" },
          },
        },
        ...extraAssignments,
      ],
    }],
    teamReports: [
      {
        id: "tr-1", seq: 1, at: "2026-12-22T05:30:00.000Z", teamId: "team-1", assignmentId: "a-1",
        kind: "completed", text: "进展 <script>alert(1)</script>", evidence: ["work/a-1.md"],
      },
      {
        id: "tr-2", seq: 2, at: "2026-12-22T05:19:00.000Z", teamId: "team-1", assignmentId: "a-2",
        kind: "completed", text: "成员仍在运行。", evidence: ["work/a-2.md"],
      },
    ],
    metrics: [
      { workspaceId: "ws-1", key: "k1", label: "已交付样本", value: 12, unit: "份", asOf: "2026-12-22T05:00:00.000Z", evidence: "work/results.md" },
      { workspaceId: "ws-1", key: "k2", label: "已复核样本", value: 8, unit: "份", asOf: "2026-12-22T05:10:00.000Z", evidence: "work/qa.md" },
      { workspaceId: "ws-1", key: "k3", label: "受阻样本", value: 1, unit: "份", asOf: "2026-12-22T05:20:00.000Z", evidence: "work/blocked.md" },
      { workspaceId: "ws-1", key: "k4", label: "第四指标不应出现", value: 99, unit: "份", asOf: "2026-12-22T05:30:00.000Z" },
    ],
    projects: [{
      workspaceId: "ws-1", name: "试点项目甲", goal: "让试点业务达标", doneWhen: "样本 20 份且独立复核",
      northStar: { key: "confirmed", label: "样本验证数", value: 17, unit: "个", asOf: "2026-12-22T05:40:00.000Z", evidence: "work/northstar.md" },
      funnel: {
        title: "验证漏斗", asOf: "2026-12-22T05:40:00.000Z",
        stages: [
          { key: "candidate", label: "候选", value: 12 },
          { key: "probe_request", label: "probe_request", value: 7, evidence: "work/probe-request.md" },
          { key: "probe_outcome", label: "probe_outcome", value: 3 },
          { key: "confirmed", label: "confirmed", value: 0 },
        ],
      },
      finalResult: {
        goalReached: false, summary: "阶段目标尚未达成",
        evidence: ["work/final.md"], residualRisks: ["样本量仍小", "外部依赖未确认"],
        nextAction: { owner: "agent", verb: "next", text: "继续扩大样本并复核下一阶段" },
      },
    }],
    projectOwners: { workspaces: [{ workspaceId: "ws-1", primary: { sessionId: "s-projectOwner", name: "负责人甲", state: "active", objective: "让试点业务达标" } }] },
    workspaces: [{ id: "ws-1", title: "试点项目甲", path: "/proj/a" }],
    legacyTasks: [{ id: "old-1", title: "旧任务", status: "cancelled", workspaceId: "ws-1" }],
    now: "2026-12-22T06:00:00.000Z",
  });
  return {
    ok: true, campaigns: [
      { summary: { id: "c-1", status: "running", objective: "交付第一批样本", workspaceId: "ws-1", label: "c-1", updatedAt: "2026-12-22T05:00:00.000Z" } },
    ],
    workbench: projection, workCards: projection.workCards, tasks: projection.tasks, projects: projection.projects,
    workspaces: [{ id: "ws-1", title: "试点项目甲", path: "/proj/a" }],
    projectOwners: { version: 1, workspaces: [{ workspaceId: "ws-1", primary: { sessionId: "s-projectOwner", name: "负责人甲", state: "active", objective: "让试点业务达标" } }] },
    attention: { actionable: 0 }, duty: null, ledger: [], manuals: [],
  };
}

function manyProjectsPayload(count) {
  const payload = wbPayload();
  const base = payload.workbench.projects[0];
  const projects = [];
  for (let i = 1; i <= count; i += 1) {
    const project = JSON.parse(JSON.stringify(base));
    const wsId = "ws-" + i;
    project.id = wsId;
    project.workspaceId = wsId;
    project.name = "项目 " + String(i).padStart(2, "0");
    project.owner = { kind: "session", id: "s-owner-" + i, name: "负责人" + i, state: "active" };
    projects.push(project);
  }
  payload.workbench.projects = projects;
  payload.workbench.counts = { ...(payload.workbench.counts || {}), projects: count };
  payload.projectOwners = {
    version: 1,
    workspaces: projects.map((project) => ({
      workspaceId: project.workspaceId,
      generation: 0,
      primary: { sessionId: project.owner.id, name: project.owner.name, state: "active", objective: project.goal },
    })),
  };
  payload.workspaces = projects.map((project) => ({ id: project.workspaceId, title: project.name, path: "/proj/" + project.workspaceId }));
  return payload;
}

function revokeFetch(payload, updatedOwners) {
  const calls = [];
  let owners = payload.projectOwners;
  const fetch = (url, init) => {
    const method = (init && init.method) || "GET";
    let body = null;
    if (init && init.body !== undefined) {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    calls.push({ url: String(url), method, body });
    if (method === "POST") owners = updatedOwners;
    // 成功的撤销会触发一次轻量工作台回读；GET 必须反映最新名册，否则会把刚撤销的负责人又画回来。
    const data = method === "POST"
      ? { ok: true, ledgerRecorded: true, projectOwners: updatedOwners }
      : { ...payload, projectOwners: owners };
    return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(data)) });
  };
  fetch.calls = calls;
  return fetch;
}

function mountWorkbench(options = {}) {
  const payload = options.payload !== undefined ? options.payload : wbPayload();
  return mountPanel({ source, panelModel, fetch: stateFetch(payload), initialHash: options.initialHash || "#/projects" });
}

// 0045：与真实 /api/workbench 同形的项目总览载荷——首屏只带项目级事实
// （负责人/主目标/北极星/漏斗/≤3 关键指标），不带 allWork/teams/reports/结果等完整详情。
function leanWorkbenchPayload(payload) {
  const wb = payload.workbench;
  const generatedAt = wb.generatedAt || "2026-12-23T00:00:00.000Z";
  const projects = (wb.projects || []).map((project) => ({
    id: project.id,
    workspaceId: project.workspaceId ?? null,
    workspacePath: project.workspacePath ?? null,
    name: project.name ?? null,
    goal: project.goal ?? null,
    stage: project.stage ?? null,
    owner: project.owner ?? null,
    northStars: Array.isArray(project.northStars) && project.northStars.length
      ? project.northStars
      : (project.northStar ? [project.northStar] : []),
    northStar: project.northStar ?? null,
    outcomeMetrics: (Array.isArray(project.outcomeMetrics) ? project.outcomeMetrics : []).slice(0, 3),
    funnel: project.funnel ?? null,
    summary: true,
  }));
  return {
    ok: true,
    version: 1,
    route: "/plugins/agent-cluster",
    generatedAt,
    workbench: {
      version: wb.version ?? 1,
      generatedAt,
      projects,
      counts: { projects: projects.length },
      sources: wb.sources ?? null,
    },
    hiddenProjects: payload.hiddenProjects && typeof payload.hiddenProjects === "object" ? { ...payload.hiddenProjects } : {},
    uiHiddenCorrupt: payload.uiHiddenCorrupt === true,
    projectOwners: payload.projectOwners ?? null,
    values: payload.values ?? null,
    standingRules: payload.standingRules ?? null,
    runtime: payload.runtime ?? null,
    seat: { attention: 0, running: 1, campaigns: 1 },
    includeArchived: false,
  };
}

function leanWorkbenchFetch(payload) {
  const calls = [];
  let detailFail = null;
  const fullProject = payload.workbench.projects[0];
  const lean = leanWorkbenchPayload(payload);
  const fetch = (url, init) => {
    const u = String(url);
    calls.push({ url: u, method: (init && init.method) || "GET" });
    if (/\/api\/workbench\/project/.test(u)) {
      if (detailFail) {
        return Promise.resolve({
          ok: false, status: detailFail.status,
          text: () => Promise.resolve(JSON.stringify({ ok: false, code: detailFail.code, error: detailFail.error })),
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ ok: true, project: JSON.parse(JSON.stringify(fullProject)) })) });
    }
    if (/\/api\/workbench\/seat/.test(u)) {
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ ok: true, seat: { attention: 2, running: 1, campaigns: 3 } })) });
    }
    if (/\/api\/workbench/.test(u)) {
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(lean)) });
    }
    if (/\/api\/state/.test(u)) {
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(payload)) });
    }
    if (/\/api\/attention/.test(u)) {
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ ok: true, campaigns: [] })) });
    }
    if (/\/api\/manuals/.test(u)) {
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ ok: true, manuals: [] })) });
    }
    return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ ok: true })) });
  };
  fetch.calls = calls;
  fetch.setDetailFailure = (status, code, error) => {
    detailFail = status ? { status, code: code || "internal_error", error: error || "模拟详情读取失败" } : null;
  };
  return fetch;
}

function findButtonByText(root, text) {
  return root.querySelectorAll("button").find((node) => node.textContent === text);
}

describe("0044 S1 项目工作台：真实面板源码 + 最小 DOM 的真实渲染", () => {
  test("首屏是紧凑卡片网格；点击卡片同页进入详情，保留北极星/≤3 指标/漏斗/结果与默认收起的细节", async () => {
    const { win, root, dispose } = mountWorkbench();
    await flushMicrotasks();
    assert.equal(win.location.hash, "#/projects");
    let wb = root.querySelector('[data-field="workbench"]');
    assert.ok(wb, "首屏没有任何 workbench");
    assert.match(wb.textContent, /项目总览/);
    assert.match(wb.textContent, /试点项目甲/);
    assert.match(wb.textContent, /负责人甲/);
    assert.equal(wb.querySelectorAll(".ac-wb-stat").length, 0, "不再有顶部统计条");
    const summary = root.querySelector('[data-field="workbench-summary"]');
    assert.ok(summary, "标题下应有一行总览");
    assert.match(summary.textContent, /项目 1/);
    assert.doesNotMatch(summary.textContent, /在办|待真人/, "首屏总览只保留项目数，不堆工作/人工计数");
    assert.equal(wb.querySelector('[data-field="workbench-pager"]'), null, "仅一页项目时不渲染分页");
    assert.doesNotMatch(wb.textContent, /工作 3（活跃 2）/, "不再用工作计数标题抢首屏");

    const card = root.querySelector('[data-field="workbench-project"]');
    assert.ok(card, "默认页应渲染项目卡片");
    assert.ok(card.querySelector('[data-field="card-northstar"]'));
    assert.ok(card.querySelector('[data-field="card-project-goal"]'));
    assert.ok(card.querySelector('[data-field="card-funnel"]'));
    assert.ok(card.querySelector('[data-field="card-outcome-metrics"]'));
    assert.match(card.textContent, /主目标：让试点业务达标/);
    assert.match(card.textContent, /样本验证数/);
    assert.match(card.textContent, /17/);
    assert.match(card.textContent, /漏斗/);
    assert.match(card.textContent, /候选\s*12/);
    assert.match(card.textContent, /已交付样本/);
    assert.doesNotMatch(card.textContent, /第四指标不应出现/, "项目卡最多展示 3 项关键指标");
    assert.equal(card.querySelector(".ac-wb-card-stats"), null, "旧的工作统计块已从卡片移除");
    assert.ok(card.querySelector('[data-field="card-owner-session"]'), "负责人有会话时卡片提供直达入口");
    assert.equal(card.querySelector('[data-field="outcome-metrics"]'), null, "卡片不内嵌完整指标");
    assert.equal(card.querySelector('[data-field="funnel"]'), null, "卡片不内嵌完整漏斗");
    assert.equal(card.querySelector('[data-field="workbench-details"]'), null, "卡片不内嵌完整细节");
    assert.equal(card.getAttribute("role"), "button");
    clickNode(card);
    wb = root.querySelector('[data-field="workbench"]');
    const section = root.querySelector('[data-field="workbench-detail"]');
    assert.ok(section, "点击卡片后同页进入项目详情");
    assert.ok(root.querySelector('[data-field="workbench-back"]'), "详情提供返回全部项目");
    const northstar = root.querySelector('[data-field="northstar"]');
    const outcomes = root.querySelector('[data-field="outcome-metrics"]');
    const funnel = root.querySelector('[data-field="funnel"]');
    const result = root.querySelector('[data-field="final-result"]');
    assert.ok(northstar && outcomes && funnel && result, "北极星/关键指标/漏斗/显式结果必须出现在项目详情");
    for (const el of [northstar, outcomes, funnel, result]) assert.equal(el.parentNode, section, "重点信息必须在项目详情直挂");
    assert.match(northstar.textContent, /北极星/);
    assert.match(northstar.textContent, /样本验证数/);
    assert.match(northstar.textContent, /17/);
    assert.match(outcomes.textContent, /关键指标/);
    assert.equal(outcomes.querySelectorAll(".ac-wb-metric").length, 3, "最多 3 项业务指标");
    assert.match(outcomes.textContent, /已交付样本/);
    assert.match(outcomes.textContent, /12/);
    assert.doesNotMatch(wb.textContent, /第四指标不应出现/, "第 4 项指标不得展示");
    assert.match(funnel.textContent, /验证漏斗/);
    assert.equal(funnel.querySelectorAll(".ac-wb-funnel-stage").length, 4);
    assert.equal(funnel.querySelectorAll(".ac-wb-funnel-arrow").length, 3);
    for (const stage of ["候选", "probe_request", "probe_outcome", "confirmed"]) assert.match(funnel.textContent, new RegExp(stage));
    assert.deepEqual(funnel.querySelectorAll(".ac-wb-funnel-value").map((el) => el.textContent), ["12", "7", "3", "0"], "层数量与顺序保真，真实 0 不隐藏");
    assert.match(result.textContent, /阶段目标尚未达成/);
    assert.match(result.textContent, /目标：未达成/);
    assert.match(result.textContent, /样本量仍小/);
    assert.match(result.textContent, /work\/final.md/);
    assert.match(result.textContent, /继续扩大样本并复核下一阶段/);

    assert.equal(wb.querySelector('[data-field="human-decisions"]'), null, "没有真实人工决定时不渲染街区");
    assert.doesNotMatch(wb.textContent, /无待真人事项|待真人事项/, "不再以空的人眼提醒占首屏");
    const details = wb.querySelector('[data-field="workbench-details"]');
    assert.ok(details, "全部工作/团队/报告/证据必须仍可展开回读");
    assert.equal(details.tagName, "DETAILS");
    assert.equal(details.hasAttribute("open"), false, "details 默认收起，不得默认展开");
    assert.match(details.querySelector("summary").textContent, /展开全部工作、团队、报告与证据/);
    // 主目标 goal 与完成标准不再折叠：首屏直挂展示（同时工作台卡片首屏也有 data-field=card-project-goal）
    const goalSummary = wb.querySelector('[data-field="project-goal-summary"]');
    assert.ok(goalSummary && !details.contains(goalSummary), "项目主目标块必须位于默认收起的 details 之外直显");
    assert.match(goalSummary.textContent, /主目标（goal）/);
    assert.match(goalSummary.textContent, /让试点业务达标/);
    assert.match(goalSummary.textContent, /完成标准（doneWhen）：样本 20 份且独立复核/);
    const cards = details.querySelectorAll('[data-field="work-card"]');
    assert.equal(cards.length, 4, "全部工作卡在折叠区");
    assert.ok(details.contains(cards.find((card) => card.getAttribute("data-work-state") === "running")));
    assert.ok(cards.some((card) => card.textContent.includes("取样二十份")));
    const reportedCard = cards.find((card) => card.textContent.includes("取样二十份"));
    const reportedCloseout = reportedCard.querySelector('[data-field="work-closeout"]');
    assert.ok(reportedCloseout, "已报待收口的团队交办必须显示独立 closeout 区块");
    assert.equal(reportedCloseout.getAttribute("data-closeout-phase"), "reported_waiting_closeout");
    assert.match(reportedCloseout.textContent, /已报待收口（交办仍进行中）/);
    assert.match(reportedCloseout.textContent, /等待原因 已收到终局报告（final_report_received）/);
    assert.match(reportedCloseout.textContent, /追等轮次 1\/8/);
    assert.match(reportedCloseout.textContent, /截止 2026-12-22T05:36:00\.000Z/);
    assert.match(reportedCloseout.textContent, /终局报告 tr-1/);
    assert.equal(reportedCloseout.getAttribute("data-receipt-state"), null, "running 阶段不得伪造终态回执");
    assert.doesNotMatch(reportedCloseout.textContent, /已完成|验收通过/);
    const failedCard = cards.find((card) => card.textContent.includes("追等超时样张"));
    const failedCloseout = failedCard.querySelector('[data-field="work-closeout"]');
    assert.ok(failedCloseout, "终态回执失败必须在工作卡直接可见");
    assert.equal(failedCloseout.getAttribute("data-closeout-phase"), "settled");
    assert.equal(failedCloseout.getAttribute("data-receipt-state"), "failed");
    assert.match(failedCloseout.textContent, /交办已收口（failed）/);
    assert.match(failedCloseout.textContent, /收口原因 追等超时（follow_up_wait_timeout）/);
    assert.match(failedCloseout.textContent, /终态回执 未送达，尝试 2 次，no_agent/);
    assert.ok(details.querySelector('[data-field="project-teams"]'));
    assert.match(details.textContent, /样本小组/);
    assert.match(details.textContent, /组长甲/);
    assert.ok(details.querySelector('[data-field="latest-evidence"]'));
    assert.match(details.textContent, /group|进展|team-report:tr-1/);
    const reports = details.querySelector('[data-field="project-reports"]');
    assert.ok(reports, "报告列表在折叠区按需回读");
    assert.equal(reports.querySelectorAll(".ac-wb-report").length, 3, "项目报告与团队汇报均可见");
    assert.match(reports.textContent, /项目报告正文/);
    assert.match(reports.textContent, /进展/);
    assert.equal(reports.querySelector("b"), null, "报告正文只作为 textContent，不执行 HTML");
    assert.match(details.textContent, /项目下一动作（agent）/);

    const wbButtonTexts = root.querySelectorAll("button").map((el) => el.textContent);
    assert.ok(wbButtonTexts.includes("打开项目负责人会话 →"), "项目负责人有真实 sessionId 时提供原生会话入口");
    assert.ok(wbButtonTexts.some((text) => text.includes("打开原生会话")), "running 团队工作卡带真实 Leader 会话入口");
    assert.ok(wbButtonTexts.includes("打开 Leader 会话 →"), "团队名册带真实 Leader 会话入口");
    // 不可信汇报文本只进 textContent，不产生可执行元素。
    assert.equal(root.querySelector("img"), null, "团队汇报/职责中的 <img> 不得变成 DOM 元素");
    assert.equal(root.querySelector("script"), null, "汇报中的 <script> 不得变成 DOM 元素");

    // 0045：项目工作台只留项目主体，旧 项目/待决策/资源 页签与抬头不再渲染。
    assert.equal(root.querySelectorAll(".ac-tab[data-zone]").length, 0);
    assert.equal(root.querySelector(".ac-tabbar"), null);
    assert.equal(root.querySelector(".ac-head"), null);
    assert.equal(root.querySelector(".ac-page-bar"), null);
    assert.equal(root.textContent.includes("项目负责人组织"), false);
    assert.equal(root.querySelector('[data-zone="projectOwner"]'), null);
    assert.equal(root.querySelector('[data-zone="values"]'), null);
    // 页头必须有显眼价值观入口；旧底部链接、旧锚点与诊断入口不再复活。
    const valuesEntry = root.querySelector('[data-field="workbench-values-link"]');
    assert.ok(valuesEntry, "项目工作台页头必须有价值观入口");
    assert.equal(valuesEntry.tagName, "BUTTON", "入口用原生按钮，键盘可操作");
    assert.equal(valuesEntry.textContent, "价值观");
    assert.match(valuesEntry.className, /ac-btn-primary/);
    assert.equal(valuesEntry.getAttribute("data-focus-key"), "workbench-values-link");
    const resourcesEntry = root.querySelector('[data-field="workbench-resources-link"]');
    assert.ok(resourcesEntry, "项目工作台页头必须有资源入口");
    assert.equal(resourcesEntry.tagName, "BUTTON", "资源入口用原生按钮，键盘可操作");
    assert.equal(resourcesEntry.textContent, "资源");
    assert.match(resourcesEntry.className, /ac-btn-sm/);
    assert.equal(resourcesEntry.getAttribute("data-focus-key"), "workbench-resources-link");
    assert.match(resourcesEntry.getAttribute("title"), /模型强度、角色手册、并行度、实例信息与诊断/);
    assert.match(resourcesEntry.getAttribute("aria-label"), /资源：模型强度/);
    assert.deepEqual(
      root.querySelector(".ac-wb-head-actions").querySelectorAll("button").map((el) => el.textContent),
      ["资源", "价值观", "刷新"],
      "页头顺序：资源、价值观、刷新，价值观保持主按钮",
    );
    assert.equal(root.querySelectorAll(".ac-wb-link").some((el) => el.getAttribute("href") === "#/values"), false);
    assert.equal(root.textContent.includes("运行信息与诊断"), false);
    assert.equal(root.querySelector('a[href="#/values"]'), null, "入口是按钮，不恢复旧价值观锚点");
    for (const href of ["#/decisions", "#/resources"]) {
      assert.equal(root.querySelector('a[href="' + href + '"]'), null);
    }
    dispose();
  });

  test("waiting_follow_up 卡不误标已报待收口：显示等待终局报告·追等", async () => {
    assert.ok(!source.includes("已报待收口 · 等待追等"), "源码不得再保留误导文案");
    const payload = wbPayload([{
      id: "a-3", state: "running", startedAt: "2026-12-22T05:00:00.000Z",
      summary: null, stopReason: null, goal: "等待追等样张", doneWhen: "样本可回读",
      closeout: {
        phase: "waiting_follow_up", reason: "members_running",
        rounds: 2, maxRounds: 8, waitStartedAt: "2026-12-22T05:26:00.000Z",
        waitDeadlineAt: "2026-12-22T05:36:00.000Z", reportId: null, reportEvidenceCount: 0,
      },
    }]);
    const { root, dispose } = mountWorkbench({ payload });
    await flushMicrotasks();
    clickNode(root.querySelector('[data-field="workbench-project"]'));
    await flushMicrotasks();
    const details = root.querySelector('[data-field="workbench-details"]');
    const card = details.querySelectorAll('[data-field="work-card"]')
      .find((item) => item.textContent.includes("等待追等样张"));
    assert.ok(card, "追等工作卡可见");
    const closeout = card.querySelector('[data-field="work-closeout"]');
    assert.ok(closeout);
    assert.equal(closeout.getAttribute("data-closeout-phase"), "waiting_follow_up");
    assert.match(closeout.textContent, /等待终局报告 · 追等（交办仍进行中）/);
    assert.doesNotMatch(closeout.textContent, /已报待收口/, "尚无终局报告时不得误标已报待收口");
    assert.match(closeout.textContent, /等待原因 members_running/);
    assert.match(closeout.textContent, /追等轮次 2\/8/);
    dispose();
  });

  test("初始 leader_turn_running 与 runner hold lead_turn_running 均显示中性原因标签", async () => {
    assert.ok(!source.includes("Leader 后续回合仍在运行"), "源码不得再保留仅适用于后续回合的旧标签");
    const payload = wbPayload([{
      id: "a-4", state: "running", startedAt: "2026-12-22T05:00:00.000Z",
      summary: null, stopReason: null, goal: "等待初始回合样张", doneWhen: "样本可回读",
      closeout: {
        phase: "waiting_final_report", reason: "leader_turn_running",
        rounds: 0, maxRounds: 8, waitStartedAt: "2026-12-22T05:00:00.000Z",
        waitDeadlineAt: "2026-12-22T06:00:00.000Z",
      },
    }, {
      id: "a-4b", state: "running", startedAt: "2026-12-22T05:00:00.000Z",
      summary: null, stopReason: null, goal: "追等 hold 原因样张", doneWhen: "样本可回读",
      closeout: {
        phase: "waiting_follow_up", reason: "lead_turn_running",
        rounds: 1, maxRounds: 8, waitDeadlineAt: "2026-12-22T06:00:00.000Z",
      },
    }]);
    const { root, dispose } = mountWorkbench({ payload });
    await flushMicrotasks();
    clickNode(root.querySelector('[data-field="workbench-project"]'));
    await flushMicrotasks();
    const card = root.querySelector('[data-field="workbench-details"]')
      .querySelectorAll('[data-field="work-card"]')
      .find((item) => item.textContent.includes("等待初始回合样张"));
    assert.ok(card);
    const closeout = card.querySelector('[data-field="work-closeout"]');
    assert.ok(closeout);
    assert.equal(closeout.getAttribute("data-closeout-phase"), "waiting_final_report");
    assert.match(closeout.querySelector(".ac-wb-closeout-title").textContent, /等待终局报告（交办仍进行中）/);
    assert.match(closeout.textContent, /等待原因 Leader 回合仍在运行（leader_turn_running）/);
    assert.doesNotMatch(closeout.textContent, /后续回合/);
    const holdCard = root.querySelector('[data-field="workbench-details"]')
      .querySelectorAll('[data-field="work-card"]')
      .find((item) => item.textContent.includes("追等 hold 原因样张"));
    assert.ok(holdCard, "runner hold 原因样张可见");
    const holdCloseout = holdCard.querySelector('[data-field="work-closeout"]');
    assert.ok(holdCloseout);
    assert.match(holdCloseout.textContent, /等待原因 Leader 回合仍在运行（lead_turn_running）/);
    dispose();
  });

  test("closeout 报告证据数显示落盘总数，不被投影保留的 8 条截断", async () => {
    const retained = Array.from({ length: 8 }, (_, index) => ({ kind: "ref", ref: `work/e-${index}.md` }));
    const payload = wbPayload([{
      id: "a-5", state: "running", startedAt: "2026-12-22T05:00:00.000Z",
      summary: null, stopReason: null, goal: "证据超过八条样张", doneWhen: "样本可回读",
      closeout: {
        phase: "reported_waiting_closeout", reason: "final_report_received",
        rounds: 1, maxRounds: 8, waitDeadlineAt: "2026-12-22T06:00:00.000Z",
        reportId: "tr-many", reportAt: "2026-12-22T05:30:00.000Z",
        reportEvidence: retained, reportEvidenceCount: 10,
      },
    }]);
    const { root, dispose } = mountWorkbench({ payload });
    await flushMicrotasks();
    clickNode(root.querySelector('[data-field="workbench-project"]'));
    await flushMicrotasks();
    const card = root.querySelector('[data-field="workbench-details"]')
      .querySelectorAll('[data-field="work-card"]')
      .find((item) => item.textContent.includes("证据超过八条样张"));
    assert.ok(card);
    const closeout = card.querySelector('[data-field="work-closeout"]');
    assert.ok(closeout);
    assert.match(closeout.textContent, /报告证据 10 条/, "不得显示被保留上限截断后的 8 条");
    assert.doesNotMatch(closeout.textContent, /报告证据 8 条/);
    dispose();
  });

  test("页头价值观按钮进入现有价值观页，返回后仍在同一项目详情且旧导航不复活", async () => {
    const { win, root, dispose } = mountWorkbench();
    await flushMicrotasks();
    assert.equal(win.location.hash, "#/projects");
    const card = root.querySelector('[data-field="workbench-project"]');
    assert.ok(card, "先进入项目详情");
    clickNode(card);
    await flushMicrotasks();
    assert.ok(root.querySelector('[data-field="workbench-detail"]'), "当前应在项目详情");
    const entry = root.querySelector('[data-field="workbench-values-link"]');
    assert.ok(entry, "详情页头也要能进价值观");
    assert.equal(entry.tagName, "BUTTON");
    clickNode(entry);
    await flushMicrotasks();
    assert.equal(win.location.hash, "#/values", "入口直达现有 values 路由");
    assert.ok(root.querySelector('[data-field="values-page"]'), "真实渲染价值观页");
    assert.equal(root.querySelector('[data-field="workbench"]'), null, "价值观页不与工作台叠渲染");
    assert.equal(root.querySelectorAll(".ac-tab[data-zone]").length, 0, "进入价值观页不复活旧三页签");
    assert.equal(root.querySelector('a[href="#/values"]'), null, "页面内不恢复旧锚点");
    const back = root.querySelector('[data-field="values-back-workbench"]');
    assert.ok(back, "价值观页提供真实返回路径");
    assert.equal(back.tagName, "BUTTON");
    clickNode(back);
    await flushMicrotasks();
    assert.equal(win.location.hash, "#/projects", "返回项目工作台");
    assert.ok(root.querySelector('[data-field="workbench"]'), "返回真实工作台");
    assert.ok(root.querySelector('[data-field="workbench-detail"]'), "从详情进入后返回仍在同一项目详情");
    assert.match(root.querySelector('[data-field="workbench-detail"]').textContent, /试点项目甲/);
    assert.ok(root.querySelector('[data-field="workbench-values-link"]'), "返回后页头价值观入口仍可达");
    assert.equal(root.querySelector('[data-field="values-page"]'), null);
    assert.equal(root.querySelectorAll(".ac-tab[data-zone]").length, 0);
    dispose();
  });

  test("页头资源按钮进入现有资源页（模型强度），不复活旧一级页签或旧锚点", async () => {
    const { win, root, dispose } = mountWorkbench();
    await flushMicrotasks();
    assert.equal(win.location.hash, "#/projects");
    const entry = root.querySelector('[data-field="workbench-resources-link"]');
    assert.ok(entry, "项目工作台页头必须有资源入口");
    assert.equal(entry.tagName, "BUTTON");
    assert.equal(root.querySelector('a[href="#/resources"]'), null, "资源入口用原生按钮，不恢复旧锚点");
    clickNode(entry);
    await flushMicrotasks();
    assert.equal(win.location.hash, "#/resources", "点击资源入口直达现有资源路由");
    const modelsTab = root.querySelector('[data-sec="models"]');
    assert.ok(modelsTab, "资源页默认落在模型强度页签");
    assert.equal(modelsTab.getAttribute("aria-current"), "true");
    assert.equal(root.querySelector('[data-field="workbench"]'), null, "资源页不与项目工作台叠渲染");
    assert.equal(root.querySelectorAll(".ac-tab[data-zone]").length, 0, "进入资源页不复活旧三页签");
    assert.equal(root.querySelector('a[href="#/resources"]'), null, "资源页内不恢复旧锚点");
    assert.ok(root.textContent.includes("模型强度（按模型覆盖）"), "资源页首屏可见模型强度");
    dispose();
  });

  test("旧组织深链 #/org、#/org/c/<key>、#/org/<group> 落地后改写成 #/projects 并显示项目页", async () => {
    for (const hash of ["#/org", "#/org/c/c1234567890abc", "#/org/g1234567890abc"]) {
      const { win, root, dispose } = mountWorkbench({ initialHash: hash });
      await flushMicrotasks();
      assert.equal(win.location.hash, "#/projects", hash + " 应被规范化回项目页");
      assert.ok(root.querySelector('[data-field="workbench"]'), hash + " 未渲染项目工作台");
      assert.equal(root.querySelector('[data-field="org-page"]'), null, hash + " 不得渲染旧组织页");
      dispose();
    }
  });

  test("空投影与旧服务端（无 workbench）诚实空态，不伪造数字", async () => {
    const empty = mountWorkbench({ payload: { ok: true, campaigns: [], workbench: buildWorkProjection({}), workspaces: [], projectOwners: {}, attention: { actionable: 0 }, ledger: [], manuals: [] } });
    await flushMicrotasks();
    assert.match(empty.root.querySelector('[data-field="workbench"]').textContent, /暂无项目/);
    assert.equal(empty.root.querySelector('[data-field="workbench"]').querySelectorAll('.ac-wb-project').length, 0);
    empty.dispose();

    const old = mountWorkbench({ payload: { ok: true, campaigns: [{ summary: { id: "c-old", status: "running", objective: "旧服务端任务" } }], workbench: null, attention: { actionable: 0 }, ledger: [], manuals: [] } });
    await flushMicrotasks();
    const wb = old.root.querySelector('[data-field="workbench"]');
    assert.ok(wb);
    assert.match(wb.textContent, /统一工作投影暂不可用/);
    assert.doesNotMatch(wb.textContent, /暂无项目/, "旧服务端缺投影时不得把缺失说成 0 项目");
    old.dispose();
  });

  test("项目卡不臆造北极星/指标/漏斗/目标/真人决定；缺失时逐块明说未上报", async () => {
    const payload = wbPayload();
    const project = payload.workbench.projects[0];
    project.goal = null;
    project.doneWhen = null;
    project.northStar = null;
    project.northStars = [];
    project.outcomeMetrics = [];
    project.funnel = null;
    project.finalResult = null;
    project.humanDecisions = [];
    const { root, dispose } = mountWorkbench({ payload });
    await flushMicrotasks();
    let wb = root.querySelector('[data-field="workbench"]');
    assert.match(wb.textContent, /尚未上报北极星/);
    const card = wb.querySelector('[data-field="workbench-project"]');
    assert.match(card.textContent, /未填写项目目标/);
    assert.match(card.textContent, /尚未上报漏斗/);
    assert.equal(card.querySelector('[data-field="card-outcome-metrics"]'), null, "无指标时不挂空指标块");
    clickNode(card);
    wb = root.querySelector('[data-field="workbench"]');
    assert.ok(root.querySelector('[data-field="workbench-detail"]'));
    assert.match(wb.textContent, /尚未上报关键指标/);
    assert.match(wb.textContent, /尚未上报漏斗/);
    assert.match(wb.textContent, /未设置项目目标/);
    assert.equal(wb.querySelector('[data-field="final-result"]'), null, "无结果事实不挂空结果卡");
    assert.equal(wb.querySelector('[data-field="human-decisions"]'), null, "无真实人工决定不挂警告");
    assert.equal(wb.querySelectorAll(".ac-wb-metric").length, 0, "缺数据不补 0 指标");
    assert.equal(wb.querySelector('[data-field="funnel"] .ac-wb-funnel-stage'), null);
    dispose();
  });

  test("固定每页 6 张：仅分页当前页卡片进 DOM，上一页/下一页/第x/y页可操作，进详情返回仍在本页", async () => {
    const { root, dispose } = mountWorkbench({ payload: manyProjectsPayload(8) });
    await flushMicrotasks();
    const visibleNames = () => root.querySelectorAll('[data-field="workbench-project"]')
      .map((card) => card.querySelector(".ac-wb-card-name").textContent);
    assert.deepEqual(visibleNames(), ["项目 01", "项目 02", "项目 03", "项目 04", "项目 05", "项目 06"]);
    assert.match(root.querySelector('[data-field="workbench-summary"]').textContent, /项目 8/);
    const pager = root.querySelector('[data-field="workbench-pager"]');
    assert.ok(pager);
    assert.match(root.querySelector('[data-field="workbench-page-info"]').textContent, /第 1 \/ 2 页/);
    assert.match(root.querySelector('[data-field="workbench-page-info"]').textContent, /共 8 个项目/);
    assert.equal(root.querySelector('[data-field="workbench-prev-page"]').disabled, true);
    assert.equal(root.querySelector('[data-field="workbench-next-page"]').disabled, false);
    assert.doesNotMatch(root.querySelector('[data-field="workbench"]').textContent, /项目 07|项目 08/, "非当前页项目不得留在 DOM");

    clickNode(root.querySelector('[data-field="workbench-next-page"]'));
    assert.deepEqual(visibleNames(), ["项目 07", "项目 08"]);
    assert.match(root.querySelector('[data-field="workbench-page-info"]').textContent, /第 2 \/ 2 页/);
    assert.equal(root.querySelector('[data-field="workbench-prev-page"]').disabled, false);
    assert.equal(root.querySelector('[data-field="workbench-next-page"]').disabled, true);
    assert.doesNotMatch(root.querySelector('[data-field="workbench"]').textContent, /项目 01/, "翻页后上一页卡片不在 DOM");

    clickNode(root.querySelector('[data-field="workbench-project"]'));
    assert.match(root.querySelector('[data-field="workbench-detail"]').textContent, /项目 07/);
    clickNode(root.querySelector('[data-field="workbench-back"]'));
    assert.deepEqual(visibleNames(), ["项目 07", "项目 08"], "返回全部项目后仍在第 2 页");
    assert.match(root.querySelector('[data-field="workbench-page-info"]').textContent, /第 2 \/ 2 页/);

    clickNode(root.querySelector('[data-field="workbench-prev-page"]'));
    assert.deepEqual(visibleNames(), ["项目 01", "项目 02", "项目 03", "项目 04", "项目 05", "项目 06"]);
    assert.match(root.querySelector('[data-field="workbench-page-info"]').textContent, /第 1 \/ 2 页/);
    dispose();
  });

  test("详情页负责人管理复用真实撤销流程：二次确认、必填 reason、同源 POST 与 expectedGeneration", async () => {
    const payload = wbPayload();
    payload.projectOwners = {
      version: 1,
      workspaces: [{
        workspaceId: "ws-1",
        generation: 4,
        primary: { projectOwnerId: "po-1", sessionId: "s-projectOwner", name: "负责人甲", state: "active", objective: "让试点业务达标" },
      }],
    };
    const updatedOwners = {
      version: 1,
      workspaces: [{ workspaceId: "ws-1", generation: 5, primary: null }],
    };
    const fetch = revokeFetch(payload, updatedOwners);
    const { root, dispose } = mountPanel({ source, panelModel, fetch, initialHash: "#/projects" });
    await flushMicrotasks();
    assert.ok(fetch.calls.some((call) => call.method === "GET" && call.url.includes("/api/workbench")));
    assert.equal(fetch.calls.some((call) => call.method === "GET" && call.url.includes("/api/state")), false, "项目首屏不得回拉 /api/state 全量");

    clickNode(root.querySelector('[data-field="workbench-project"]'));
    assert.ok(root.querySelector('[data-field="workbench-detail"]'));
    const toggle = root.querySelector('[data-field="workbench-owner-manage-toggle"]');
    assert.ok(toggle, "详情页必须提供清晰可见的负责人管理入口");
    assert.match(toggle.textContent, /负责人管理/);
    assert.match(toggle.textContent, /撤销负责人/);
    assert.equal(root.querySelector('[data-field="workbench-owner-manage"]'), null, "负责人管理默认不展开");
    clickNode(toggle);
    const management = root.querySelector('[data-field="workbench-owner-manage"]');
    assert.ok(management);
    assert.match(management.textContent, /项目负责人名册身份管理/);
    const action = root.querySelector('[data-field="project-owner-revoke"]');
    assert.ok(action, "恢复真实撤销按钮");
    assert.match(action.textContent, /撤销/);

    clickNode(action);
    assert.ok(root.querySelector('[data-field="project-owner-revoke-confirm"]'), "第一次点击只进入二次确认");
    assert.equal(fetch.calls.filter((call) => call.method === "POST").length, 0);
    clickNode(root.querySelector('[data-field="project-owner-revoke-cancel"]'));
    assert.equal(root.querySelector('[data-field="project-owner-revoke-confirm"]'), null);
    assert.equal(fetch.calls.filter((call) => call.method === "POST").length, 0);

    clickNode(root.querySelector('[data-field="project-owner-revoke"]'));
    assert.ok(root.querySelector('[data-field="project-owner-revoke-reason"]'));
    clickNode(root.querySelector('[data-field="project-owner-revoke-confirm-ok"]'));
    assert.equal(fetch.calls.filter((call) => call.method === "POST").length, 0, "空原因不得提交");
    assert.match(root.textContent, /请先填写撤销原因/);

    const reasonInput = root.querySelector('[data-field="project-owner-revoke-reason"]');
    inputNode(reasonInput, "已交清 HANDOVER，由新负责人接管");
    clickNode(root.querySelector('[data-field="project-owner-revoke-confirm-ok"]'));
    await flushMicrotasks();
    const posts = fetch.calls.filter((call) => call.method === "POST");
    assert.equal(posts.length, 1);
    assert.ok(posts[0].url.includes("/api/projectOwners/revoke"));
    assert.deepEqual(posts[0].body, {
      workspaceId: "ws-1",
      role: "primary",
      reason: "已交清 HANDOVER，由新负责人接管",
      confirm: true,
      projectOwnerId: "po-1",
      sessionId: "s-projectOwner",
      expectedGeneration: 4,
    });
    assert.match(root.textContent, /已撤销该在岗项目负责人/);
    assert.equal(root.querySelector('[data-field="project-owner-revoke"]'), null, "成功后的名册投影不再显示可撤销行");
    assert.match(root.querySelector('[data-field="workbench-owner-manage"]').textContent, /没有可撤销的在岗项目负责人/);
    dispose();
  });

});

function projectHideFetch(payload, options) {
  const opts = options || {};
  const hidden = Object.create(null);
  const calls = [];
  const fetch = (url, init) => {
    const method = (init && init.method) || "GET";
    let body = null;
    if (init && init.body !== undefined) body = JSON.parse(init.body);
    calls.push({ url: String(url), method, body });
    if (method === "POST" && String(url).includes("/api/projects/hide")) {
      if (opts.failPost) {
        return Promise.resolve({
          ok: false, status: 500,
          text: () => Promise.resolve(JSON.stringify({ ok: false, code: "ui_hidden_write_failed", error: "模拟写盘失败" })),
        });
      }
      const wantHidden = body.hidden !== false;
      if (wantHidden) hidden[body.id] = { hiddenAt: "2026-12-22T06:00:00.000Z", by: "human:test", name: body.expectedName, note: "" };
      else delete hidden[body.id];
      const result = { ok: true, id: body.id, hidden: wantHidden, changed: true, hiddenProjects: { ...hidden }, at: "2026-12-22T06:00:00.000Z", ledgerRecorded: true };
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(result)) });
    }
    const state = JSON.parse(JSON.stringify(payload));
    state.hiddenProjects = { ...hidden };
    state.workbench = excludeHiddenProjects(state.workbench, { ...hidden });
    state.workCards = state.workbench.workCards;
    state.tasks = state.workbench.tasks;
    state.projects = state.workbench.projects;
    return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(state)) });
  };
  fetch.calls = calls;
  return fetch;
}

test("项目卡片 UI 删除：卡内二次确认、取消不写、确认 POST、成功后从列表消失并可展开恢复、恢复后重现", async () => {
  const payload = wbPayload();
  payload.hiddenProjects = {};
  const fetch = projectHideFetch(payload);
  const { root, dispose } = mountPanel({ source, panelModel, fetch, initialHash: "#/projects" });
  await flushMicrotasks();
  const card = root.querySelector('[data-field="workbench-project"]');
  assert.ok(card);
  const projectId = card.getAttribute("data-project-id");
  assert.ok(projectId.startsWith("project:"));
  assert.equal(root.querySelector('[data-field="workbench-hidden-list"]'), null, "没有隐藏项目时不占首页");
  assert.ok(root.querySelector('[data-field="workbench-project-hide"]'));
  clickNode(root.querySelector('[data-field="workbench-project-hide"]'));
  assert.equal(root.querySelector('[data-field="workbench-detail"]'), null, "点删除不得打开详情");
  assert.equal(fetch.calls.filter((call) => call.method === "POST").length, 0);
  let dialog = root.querySelector('[data-field="workbench-hide-confirm"]');
  assert.ok(dialog);
  assert.equal(dialog.getAttribute("role"), "alertdialog");
  assert.match(dialog.textContent, /可随时/);
  assert.match(dialog.textContent, /恢复/);
  assert.match(dialog.textContent, /不会删除工作文件/);
  clickNode(root.querySelector('[data-field="workbench-hide-cancel"]'));
  assert.equal(root.querySelector('[data-field="workbench-hide-confirm"]'), null);
  assert.equal(fetch.calls.filter((call) => call.method === "POST").length, 0);
  assert.ok(root.querySelector('[data-field="workbench-project"]'));

  clickNode(root.querySelector('[data-field="workbench-project-hide"]'));
  clickNode(root.querySelector('[data-field="workbench-hide-confirm-ok"]'));
  assert.match(root.querySelector('[data-field="workbench-hide-confirm-ok"]').textContent, /删除中/);
  await flushMicrotasks();
  const posts = fetch.calls.filter((call) => call.method === "POST");
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, { id: projectId, expectedName: "试点项目甲", hidden: true, confirm: true });
  assert.equal(root.querySelector('[data-field="workbench-project"]'), null, "成功确认后才由回读投影移除卡片");
  assert.match(root.textContent, /已删除项目（1 个，可恢复）/);
  assert.match(root.querySelector('[data-field="workbench-hidden-notice"]').textContent, /已删除项目卡片/);

  const list = root.querySelector('[data-field="workbench-hidden-list"]');
  list.open = true;
  const toggles = list.listeners.get("toggle") || [];
  assert.ok(toggles.length);
  toggles[0]();
  const row = root.querySelector('[data-field="workbench-hidden-project"]');
  assert.ok(row);
  assert.equal(row.getAttribute("data-project-id"), projectId);
  assert.match(root.querySelector(".ac-wb-hidden-meta").textContent, /删除于/);
  assert.match(root.querySelector(".ac-wb-hidden-meta").textContent, /未删除/);
  assert.ok(root.querySelector('[data-field="workbench-hidden-restore"]'));
  clickNode(root.querySelector('[data-field="workbench-hidden-restore"]'));
  await flushMicrotasks();
  const afterRestore = fetch.calls.filter((call) => call.method === "POST");
  assert.equal(afterRestore.length, 2);
  assert.deepEqual(afterRestore[1].body, { id: projectId, hidden: false });
  assert.ok(root.querySelector('[data-field="workbench-project"]'), "恢复后卡片应重新出现");
  assert.match(root.querySelector('[data-field="workbench-hidden-notice"]').textContent, /已恢复项目卡片/);
  assert.equal(root.querySelector('[data-field="workbench-hidden-list"]'), null, "恢复后无隐藏项目，不保留空区域");
  dispose();
});

test("项目卡片 UI 删除失败：可见错误、卡片与确认框保留、可重试后再取消；损坏隐藏表有显著告警", async () => {
  const payload = wbPayload();
  payload.hiddenProjects = {};
  payload.uiHiddenCorrupt = true;
  const fetch = projectHideFetch(payload, { failPost: true });
  const { root, dispose } = mountPanel({ source, panelModel, fetch, initialHash: "#/projects" });
  await flushMicrotasks();
  assert.ok(root.querySelector('[data-field="workbench-ui-hidden-corrupt"]'));
  assert.match(root.textContent, /隐藏表 ui-hidden\.json 无法解析/);
  assert.ok(root.querySelector('[data-field="workbench-project"]'));
  clickNode(root.querySelector('[data-field="workbench-project-hide"]'));
  clickNode(root.querySelector('[data-field="workbench-hide-confirm-ok"]'));
  await flushMicrotasks();
  assert.ok(root.querySelector('[data-field="workbench-project"]'), "失败不得乐观删除卡片");
  assert.ok(root.querySelector('[data-field="workbench-hide-confirm"]'), "失败保留确认框以重试");
  const err = root.querySelector('[data-field="workbench-hidden-error"]');
  assert.ok(err);
  assert.equal(err.getAttribute("role"), "alert");
  assert.match(err.textContent, /删除项目卡片失败：模拟写盘失败/);
  assert.equal(root.querySelector('[data-field="workbench-hide-confirm-ok"]').disabled, false);
  assert.equal(fetch.calls.filter((call) => call.method === "POST").length, 1);
  clickNode(root.querySelector('[data-field="workbench-hide-cancel"]'));
  assert.equal(root.querySelector('[data-field="workbench-hide-confirm"]'), null);
  assert.equal(root.querySelector('[data-field="workbench-hidden-error"]'), null);
  assert.ok(root.querySelector('[data-field="workbench-project"]'));
  dispose();
});

// ---------------------------------------------------------------------------
// 项目默认并行度限额：项目详情内真实渲染 + POST + 刷新 + 失败/损坏/缺投影兼容
// ---------------------------------------------------------------------------

function parallelismPayload(overrides = {}) {
  const payload = wbPayload();
  payload.workbench.projects[0].projectCapacity = {
    workspaceId: "ws-1", limit: 5, defaultLimit: 5, configured: false,
    active: 2, draining: 1, counted: 3, remaining: 2,
    overCapacity: false, status: "within_limit", readOnly: false, editable: true,
    updatedAt: null, updatedBy: null, message: null,
    ...overrides,
  };
  return payload;
}

function parallelismFetch(payload, onPost) {
  const calls = [];
  const fetch = (url, init = {}) => {
    const method = init.method || "GET";
    let body = null;
    if (init && init.body !== undefined) {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    calls.push({ url: String(url), method, body });
    if (String(url).includes("/api/projects/parallelism")) {
      const outcome = onPost(body);
      const status = outcome && outcome.status ? outcome.status : 200;
      const result = outcome && outcome.payload !== undefined ? outcome.payload : outcome;
      return Promise.resolve({ ok: status >= 200 && status < 300, status, text: () => Promise.resolve(JSON.stringify(result)) });
    }
    if (String(url).includes("/api/workbench") || String(url).includes("/api/state")) {
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(payload)) });
    }
    return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve("{}") });
  };
  fetch.calls = calls;
  return fetch;
}

test("项目详情默认并行度限额：默认5/已用/剩余/原生 subagent 说明；合法保存 POST 刷新并提示；非法输入不发请求", async () => {
  const payload = parallelismPayload();
  const fetch = parallelismFetch(payload, (body) => {
    payload.workbench.projects[0].projectCapacity = {
      ...payload.workbench.projects[0].projectCapacity,
      limit: body.limit, configured: true, remaining: 6, status: "within_limit", overCapacity: false,
      updatedAt: "2026-12-22T20:30:00.000Z", updatedBy: "owner:local",
    };
    return { ok: true, changed: true, limit: body.limit, previousLimit: 5, ledgerRecorded: true };
  });
  const { root, dispose } = mountPanel({ source, panelModel, fetch, initialHash: "#/projects" });
  try {
    await flushMicrotasks();
    assert.equal(root.querySelector('[data-field="project-parallelism"]'), null, "卡片首屏不展开详情配置");
    clickNode(root.querySelector('[data-field="workbench-project"]'));
    let section = root.querySelector('[data-field="project-parallelism"]');
    assert.ok(section, "项目详情应有默认并行度限额区");
    assert.match(section.textContent, /默认并行度限额/);
    assert.match(root.querySelector('[data-field="project-parallelism-status"]').textContent, /^默认$/);
    assert.match(section.textContent, /当前限额 5 支常驻团队（每支 1 个独立 Leader 会话；默认 5）/);
    assert.match(section.textContent, /已用 3 支：active 2 · draining 1/);
    assert.match(section.textContent, /剩余可新增 2 支/);
    assert.match(section.textContent, /Session 内 DSH 原生 subagent 不占这个额度/);
    const input = root.querySelector('[data-field="project-parallelism-input"]');
    const save = root.querySelector('[data-field="project-parallelism-save"]');
    assert.equal(input.value, "5");
    assert.equal(input.type, "number");
    assert.equal(input.min, "1");
    assert.ok(save);
    const getsBefore = fetch.calls.filter((call) => call.method === "GET" && call.url.includes("/api/workbench")).length;

    inputNode(input, "9");
    clickNode(save);
    await flushMicrotasks();
    const posts = fetch.calls.filter((call) => call.method === "POST");
    assert.equal(posts.length, 1);
    assert.match(posts[0].url, /\/api\/projects\/parallelism$/);
    assert.deepEqual(posts[0].body, { workspaceId: "ws-1", limit: 9 });
    assert.ok(fetch.calls.filter((call) => call.method === "GET" && call.url.includes("/api/workbench")).length > getsBefore,
      "保存成功必须轻量回读工作台（/api/workbench 及其详情）");
    assert.equal(fetch.calls.some((call) => call.method === "GET" && call.url.includes("/api/state")), false,
      "工作台动作不得回退 /api/state 全量");
    section = root.querySelector('[data-field="project-parallelism"]');
    const notice = root.querySelector('[data-field="project-parallelism-notice"]');
    assert.ok(notice, "保存成功应有提示");
    assert.match(notice.textContent, /已保存项目默认并行度限额：9 支常驻团队（每支 1 个独立 Leader 会话）/);
    assert.equal(root.querySelector('[data-field="project-parallelism-input"]').value, "9");
    assert.equal(root.querySelector('[data-field="project-parallelism-error"]'), null);
    assert.match(section.textContent, /当前限额 9 支常驻团队（每支 1 个独立 Leader 会话；按项目配置）/);
    assert.match(section.textContent, /剩余可新增 6 支/);

    // 非法输入：本地拦截，不发 POST、不刷新，保留原值并就地报错。
    const postsBeforeIllegal = fetch.calls.filter((call) => call.method === "POST").length;
    const getsBeforeIllegal = fetch.calls.filter((call) => call.method === "GET" && call.url.includes("/api/workbench")).length;
    inputNode(root.querySelector('[data-field="project-parallelism-input"]'), "1.5");
    clickNode(root.querySelector('[data-field="project-parallelism-save"]'));
    await flushMicrotasks();
    assert.equal(fetch.calls.filter((call) => call.method === "POST").length, postsBeforeIllegal, "非法输入不得发出 POST");
    assert.equal(fetch.calls.filter((call) => call.method === "GET" && call.url.includes("/api/workbench")).length, getsBeforeIllegal);
    assert.match(root.querySelector('[data-field="project-parallelism-error"]').textContent, /请输入 ≥1 的整数/);
    assert.equal(root.querySelector('[data-field="project-parallelism-input"]').value, "1.5");
  } finally {
    dispose();
  }
});

test("默认并行度保存失败：展示服务端错误、保留草稿不发成功提示；旧 payload 与损坏配置无表单", async () => {
  const payload = parallelismPayload();
  const fetch = parallelismFetch(payload, () => ({
    status: 500,
    payload: { ok: false, code: "project_parallelism_write_failed", error: "写入失败：磁盘只读" },
  }));
  const first = mountPanel({ source, panelModel, fetch, initialHash: "#/projects" });
  try {
    await flushMicrotasks();
    clickNode(first.root.querySelector('[data-field="workbench-project"]'));
    inputNode(first.root.querySelector('[data-field="project-parallelism-input"]'), "7");
    clickNode(first.root.querySelector('[data-field="project-parallelism-save"]'));
    await flushMicrotasks();
    const posts = fetch.calls.filter((call) => call.method === "POST");
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0].body, { workspaceId: "ws-1", limit: 7 });
    const errorBox = first.root.querySelector('[data-field="project-parallelism-error"]');
    assert.ok(errorBox);
    assert.match(errorBox.textContent, /写入失败：磁盘只读/);
    assert.equal(first.root.querySelector('[data-field="project-parallelism-notice"]'), null);
    assert.equal(first.root.querySelector('[data-field="project-parallelism-input"]').value, "7", "失败后保留用户草稿");
  } finally {
    first.dispose();
  }

  // 配置损坏：只读说明，无 input/save。
  const broken = parallelismPayload({
    limit: null, configured: false, counted: 2, remaining: null,
    overCapacity: false, status: "state_invalid", readOnly: true, editable: false,
    message: "project-parallelism.json 损坏：不是合法 JSON；修复后恢复",
  });
  const second = mountPanel({ source, panelModel, fetch: stateFetch(broken), initialHash: "#/projects" });
  try {
    await flushMicrotasks();
    clickNode(second.root.querySelector('[data-field="workbench-project"]'));
    const section = second.root.querySelector('[data-field="project-parallelism"]');
    assert.match(second.root.querySelector('[data-field="project-parallelism-status"]').textContent, /配置损坏 · 只读/);
    assert.match(section.textContent, /已用 2 支常驻团队/);
    assert.match(section.textContent, /修复后恢复/);
    assert.equal(second.root.querySelector('[data-field="project-parallelism-input"]'), null);
    assert.equal(second.root.querySelector('[data-field="project-parallelism-save"]'), null);
  } finally {
    second.dispose();
  }

  // 旧服务端未提供 projectCapacity：如实说明不可配置，不伪造默认 5 的表单。
  const legacy = wbPayload();
  delete legacy.workbench.projects[0].projectCapacity;
  const third = mountPanel({ source, panelModel, fetch: stateFetch(legacy), initialHash: "#/projects" });
  try {
    await flushMicrotasks();
    clickNode(third.root.querySelector('[data-field="workbench-project"]'));
    const section = third.root.querySelector('[data-field="project-parallelism"]');
    assert.ok(section);
    assert.match(section.textContent, /服务端未提供本项目并行度投影/);
    assert.equal(third.root.querySelector('[data-field="project-parallelism-input"]'), null);
    assert.equal(third.root.querySelector('[data-field="project-parallelism-save"]'), null);
  } finally {
    third.dispose();
  }
});

test("0045 首屏瘦身：只请求 /api/workbench，卡片不带完整详情，点开后才懒加载详情", async () => {
  const payload = wbPayload();
  const fetch = leanWorkbenchFetch(payload);
  const { root, dispose } = mountPanel({ source, panelModel, fetch, initialHash: "#/projects" });
  try {
    await flushMicrotasks();
    assert.deepEqual(fetch.calls.map((call) => new URL(call.url, "http://127.0.0.1").pathname.replace(/^.*\/api\//, "/api/")), ["/api/workbench"],
      "首屏只允许一次轻量工作台请求");
    const wb = root.querySelector('[data-field="workbench"]');
    assert.ok(wb);
    assert.match(wb.textContent, /项目 1/);
    assert.equal(root.querySelector('[data-field="workbench-detail"]'), null);
    const card = root.querySelector('[data-field="workbench-project"]');
    assert.ok(card.querySelector('[data-field="card-project-goal"]'));
    assert.ok(card.querySelector('[data-field="card-northstar"]'));
    assert.ok(card.querySelector('[data-field="card-funnel"]'), "总览卡展示项目级漏斗事实");
    assert.ok(card.querySelector('[data-field="card-outcome-metrics"]'), "总览卡展示最多 3 项关键指标");
    assert.equal(card.querySelector(".ac-wb-card-stats"), null);
    assert.equal(card.querySelector('[data-field="workbench-details"]'), null, "完整工作/团队/报告/证据不得随总览卡下发");
    assert.equal(root.querySelector('[data-field="outcome-metrics"]'), null, "卡片不得内嵌完整指标");
    assert.equal(root.querySelector('[data-field="funnel"]'), null, "卡片不得内嵌漏斗");

    clickNode(root.querySelector('[data-field="workbench-project"]'));
    assert.ok(root.querySelector('[data-field="workbench-detail-loading"]'), "详情未到达时必须明确加载态");
    assert.equal(root.querySelector('[data-field="workbench-detail"]'), null, "摘要不得冒充完整详情");
    await flushMicrotasks();
    assert.ok(root.querySelector('[data-field="workbench-detail"]'), "详情到达后展示完整项目");
    assert.equal(root.querySelector('[data-field="workbench-detail-loading"]'), null);
    assert.ok(root.querySelector('[data-field="outcome-metrics"]'));
    assert.ok(root.querySelector('[data-field="funnel"]'));
    assert.equal(fetch.calls.filter((call) => call.url.includes("/api/workbench/project")).length, 1);
    assert.equal(fetch.calls.some((call) => call.url.includes("/api/state")), false, "工作台不得回拉 /api/state");

    // 刷新按钮：重新拉轻量列表 + 已打开详情，依然不碰 /api/state。
    const before = fetch.calls.length;
    clickNode(findButtonByText(root, "刷新"));
    await flushMicrotasks();
    const after = fetch.calls.slice(before);
    assert.ok(after.some((call) => /\/api\/workbench(\?|$)/.test(call.url)), "刷新应请求轻量工作台");
    assert.ok(after.some((call) => /\/api\/workbench\/project\?id=/.test(call.url)), "刷新保留已打开详情");
    assert.equal(after.some((call) => /\/api\/state/.test(call.url)), false);
    assert.equal(fetch.calls.some((call) => /\/api\/state/.test(call.url)), false);
    assert.ok(root.querySelector('[data-field="workbench-detail"]'), "刷新后详情仍在");
  } finally {
    dispose();
  }
});

test("0045 懒详情失败：展示可见错误/重试/返回，不显示空项目；重试成功恢复详情", async () => {
  const payload = wbPayload();
  const fetch = leanWorkbenchFetch(payload);
  fetch.setDetailFailure(500, "internal_error", "模拟详情故障");
  const { root, dispose } = mountPanel({ source, panelModel, fetch, initialHash: "#/projects" });
  try {
    await flushMicrotasks();
    clickNode(root.querySelector('[data-field="workbench-project"]'));
    await flushMicrotasks();
    const failure = root.querySelector('[data-field="workbench-detail-error"]');
    assert.ok(failure, "详情失败必须有可见错误态");
    assert.equal(failure.getAttribute("role"), "alert");
    assert.match(failure.textContent, /项目详情读取失败：模拟详情故障/);
    assert.ok(failure.querySelector('[data-field="workbench-detail-retry"]'), "失败态提供重试");
    assert.ok(failure.querySelector('[data-field="workbench-back"]'), "失败态提供返回");
    assert.equal(root.querySelector('[data-field="workbench-detail"]'), null, "失败时不得渲染空详情");
    assert.equal(root.querySelector('[data-field="project-parallelism"]'), null);

    fetch.setDetailFailure(null);
    clickNode(failure.querySelector('[data-field="workbench-detail-retry"]'));
    assert.ok(root.querySelector('[data-field="workbench-detail-loading"]'), "重试进入加载态");
    await flushMicrotasks();
    assert.ok(root.querySelector('[data-field="workbench-detail"]'), "重试成功后展示完整详情");
    assert.equal(root.querySelector('[data-field="workbench-detail-error"]'), null);
    assert.equal(fetch.calls.some((call) => call.url.includes("/api/state")), false);

    clickNode(root.querySelector('[data-field="workbench-back"]'));
    assert.equal(root.querySelector('[data-field="workbench-detail"]'), null, "返回项目列表");
    assert.ok(root.querySelector('[data-field="workbench-project"]'));
  } finally {
    dispose();
  }
});

test("0045 已有详情的静默刷新失败：保留上次详情并显示可见提示，不清成空", async () => {
  const payload = wbPayload();
  const fetch = leanWorkbenchFetch(payload);
  const { root, dispose } = mountPanel({ source, panelModel, fetch, initialHash: "#/projects" });
  try {
    await flushMicrotasks();
    clickNode(root.querySelector('[data-field="workbench-project"]'));
    await flushMicrotasks();
    assert.ok(root.querySelector('[data-field="workbench-detail"]'));

    fetch.setDetailFailure(500, "internal_error", "模拟刷新故障");
    clickNode(findButtonByText(root, "刷新"));
    await flushMicrotasks();
    assert.ok(root.querySelector('[data-field="workbench-detail"]'), "刷新失败不得清空已加载详情");
    assert.equal(root.querySelector('[data-field="workbench-detail-error"]'), null, "已有详情时不退回整页错误态");
    const notice = root.querySelector('[data-field="workbench-quiet-error"]');
    assert.ok(notice, "静默刷新失败必须可见提示");
    assert.match(notice.textContent, /项目详情刷新失败：模拟刷新故障（已保留上次详情）/);
    assert.equal(fetch.calls.some((call) => call.url.includes("/api/state")), false);
  } finally {
    dispose();
  }
});

test("0045 路由补拉：待决策需要全量 campaigns 时补拉一次 /api/state，回项目页只回轻量", async () => {
  const payload = wbPayload();
  const fetch = leanWorkbenchFetch(payload);
  const { win, root, dispose } = mountPanel({ source, panelModel, fetch, initialHash: "#/projects" });
  try {
    await flushMicrotasks();
    win.location.hash = "#/decisions";
    await flushMicrotasks();
    const stateCalls = fetch.calls.filter((call) => /\/api\/state(\?|$)/.test(call.url));
    assert.equal(stateCalls.length, 1, "进入待决策（或任务深链）应补拉一次全量 state");
    win.location.hash = "#/projects";
    await flushMicrotasks();
    assert.equal(fetch.calls.filter((call) => /\/api\/state(\?|$)/.test(call.url)).length, 1,
      "回到项目页不得再次拉全量 state");
    assert.ok(fetch.calls.filter((call) => /\/api\/workbench(\?|$)/.test(call.url)).length >= 2,
      "回到项目页应刷新轻量工作台");
    assert.ok(root.querySelector('[data-field="workbench"]'));
  } finally {
    dispose();
  }
});

test("0045 跨路由竞态：慢返回的轻量工作台不覆盖待决策已加载的全量数据", async () => {
  const payload = wbPayload();
  const baseFetch = leanWorkbenchFetch(payload);
  const calls = [];
  const pendingWorkbench = [];
  const fetch = (url, init) => {
    const u = String(url);
    calls.push(u);
    if (/\/api\/workbench(\?|$)/.test(u)) {
      return new Promise((resolve) => {
        pendingWorkbench.push(() => resolve({
          ok: true, status: 200,
          text: () => Promise.resolve(JSON.stringify(leanWorkbenchPayload(payload))),
        }));
      });
    }
    return baseFetch(url, init);
  };
  const { win, dispose } = mountPanel({ source, panelModel, fetch, initialHash: "#/projects" });
  try {
    await flushMicrotasks();
    assert.equal(calls.filter((u) => /\/api\/workbench(\?|$)/.test(u)).length, 1);
    win.location.hash = "#/decisions";
    await flushMicrotasks();
    assert.ok(calls.some((u) => /\/api\/state(\?|$)/.test(u)), "进入待决策应拉全量数据");
    assert.equal(pendingWorkbench.length, 1);

    pendingWorkbench[0]();
    await flushMicrotasks();
    win.location.hash = "#/projects";
    await flushMicrotasks();
    assert.equal(calls.filter((u) => /\/api\/workbench(\?|$)/.test(u)).length, 2,
      "回项目页应能刷新轻量（全量标志未被旧摘要覆盖），旧摘要本身不得生效");
  } finally {
    dispose();
  }
});

test("0045 价值观路由首屏也只有轻量工作台请求（含 values/standingRules），不拉全量 state", async () => {
  const payload = wbPayload();
  const fetch = leanWorkbenchFetch(payload);
  const { root, dispose } = mountPanel({ source, panelModel, fetch, initialHash: "#/values" });
  try {
    await flushMicrotasks();
    assert.ok(root.querySelector('[data-field="values-page"]'));
    assert.equal(fetch.calls.some((call) => call.url.includes("/api/state")), false);
    assert.ok(fetch.calls.some((call) => /\/api\/workbench(\?|$)/.test(call.url)));
  } finally {
    dispose();
  }
});

test("0045 座位角标：读取 /api/workbench/seat 的 attention/running/campaigns，不请求 /api/state", async () => {
  const fetch = leanWorkbenchFetch(wbPayload());
  const booted = bootPanel({ source, panelModel, fetch });
  const container = booted.doc.createElement("div");
  const disposeSeat = booted.panel.mountSeat(container, {});
  try {
    await flushMicrotasks();
    assert.ok(fetch.calls.some((call) => /\/api\/workbench\/seat/.test(call.url)));
    assert.equal(fetch.calls.some((call) => /\/api\/state/.test(call.url)), false);
    const seat = container.firstChild;
    assert.ok(seat);
    assert.equal(seat.getAttribute("data-tone"), "warn");
    assert.match(seat.textContent, /2 待决策/);
    assert.match(seat.querySelector(".ac-seat-btn").title, /有 2 个集群需要人工决定/);
  } finally {
    disposeSeat();
  }
});

test("项目卡与详情展示 1–5 项 northStars 不截断，并兼容旧 northStar 单值", async () => {
  const stars = [1, 2, 3, 4, 5].map((i) => ({
    key: `goal-${i}`, label: `多目标${i}`, value: i * 10, unit: "项",
    asOf: "2026-12-22T05:00:00.000Z", evidence: `work/goal-${i}.md`,
  }));
  const payload = wbPayload();
  const project = payload.workbench.projects[0];
  project.northStars = stars;
  project.northStar = stars[0];
  const { root, dispose } = mountWorkbench({ payload });
  await flushMicrotasks();
  const card = root.querySelector('[data-field="workbench-project"]');
  assert.equal(card.querySelector('[data-field="card-northstar"]').querySelectorAll(".ac-wb-card-north-item").length, 5);
  for (const star of stars) assert.ok(card.textContent.includes(star.label), `项目卡应展示 ${star.label}`);
  clickNode(card);
  await flushMicrotasks();
  const detail = root.querySelector('[data-field="northstar"]');
  assert.equal(detail.querySelectorAll(".ac-wb-north-item").length, 5, "详情展示全部 5 项不截断");
  for (const star of stars) assert.ok(detail.textContent.includes(String(star.value)), `详情应展示 ${star.value}`);
  dispose();

  const legacyPayload = wbPayload();
  const legacyProject = legacyPayload.workbench.projects[0];
  delete legacyProject.northStars;
  legacyProject.northStar = { key: "legacy", label: "旧北极星", value: 7, unit: "个", asOf: "2026-12-22T05:00:00.000Z" };
  const legacy = mountWorkbench({ payload: legacyPayload });
  await flushMicrotasks();
  const legacyCard = legacy.root.querySelector('[data-field="workbench-project"]');
  assert.match(legacyCard.textContent, /旧北极星/);
  assert.match(legacyCard.textContent, /7/);
  clickNode(legacyCard);
  await flushMicrotasks();
  const legacyDetail = legacy.root.querySelector('[data-field="northstar"]');
  assert.match(legacyDetail.textContent, /旧北极星/);
  assert.match(legacyDetail.textContent, /7/);
  legacy.dispose();
});

test("0045 旧服务端回退：404 后记住标志，刷新不再重打 /api/workbench", async () => {
  const payload = wbPayload();
  const baseFetch = stateFetch(payload);
  const calls = [];
  let workbenchAttempts = 0;
  const fetch = (url, init) => {
    const u = String(url);
    calls.push({ url: u, method: (init && init.method) || "GET" });
    if (/\/api\/workbench/.test(u)) {
      workbenchAttempts += 1;
      return Promise.resolve({
        ok: false, status: 404,
        text: () => Promise.resolve(JSON.stringify({ ok: false, code: "not_found", error: "not found" })),
      });
    }
    return baseFetch(url, init);
  };
  const { root, dispose } = mountPanel({ source, panelModel, fetch, initialHash: "#/projects" });
  try {
    await flushMicrotasks();
    assert.equal(workbenchAttempts, 1, "旧服务端首次尝试一次轻量端点");
    assert.ok(root.querySelector('[data-field="workbench"]'), "回退后仍能显示完整投影");
    const stateBefore = calls.filter((call) => /\/api\/state(\?|$)/.test(call.url)).length;
    assert.equal(stateBefore, 1, "404 后首次回退必须拉一次全量 state");

    clickNode(findButtonByText(root, "刷新"));
    await flushMicrotasks();
    assert.equal(workbenchAttempts, 1, "已记住旧服务端，后续刷新不得重打轻量端点");
    assert.equal(calls.filter((call) => /\/api\/state(\?|$)/.test(call.url)).length, stateBefore + 1,
      "刷新直接走全量 state");
  } finally {
    dispose();
  }
});

test("0045 旧服务端座位：404 后从 /api/state 派生角标并记住回退", async () => {
  const payload = wbPayload();
  const calls = [];
  let seatAttempts = 0;
  let stateCalls = 0;
  const fetch = (url) => {
    const u = String(url);
    calls.push({ url: u, method: "GET" });
    if (/\/api\/workbench\/seat/.test(u)) {
      seatAttempts += 1;
      return Promise.resolve({
        ok: false, status: 404,
        text: () => Promise.resolve(JSON.stringify({ ok: false, code: "not_found", error: "not found" })),
      });
    }
    if (/\/api\/state(\?|$)/.test(u)) {
      stateCalls += 1;
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(payload)) });
    }
    return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ ok: true })) });
  };
  const booted = bootPanel({ source, panelModel, fetch });
  const container = booted.doc.createElement("div");
  let disposeSeat = booted.panel.mountSeat(container, {});
  try {
    await flushMicrotasks();
    assert.equal(seatAttempts, 1, "先尝试新 seat 端点");
    assert.equal(stateCalls, 1, "404 后按旧实现从 /api/state 派生");
    const seat = container.firstChild;
    assert.ok(seat);
    assert.equal(seat.getAttribute("data-tone"), "ok");
    assert.match(seat.querySelector(".ac-seat-btn").title, /1 个集群/);

    disposeSeat();
    disposeSeat = booted.panel.mountSeat(container, {});
    await flushMicrotasks();
    assert.equal(seatAttempts, 1, "记住回退后再次挂载不得重打轻量 seat 端点");
    assert.equal(stateCalls, 2, "后续直接走全量 state");
  } finally {
    disposeSeat();
  }
});
