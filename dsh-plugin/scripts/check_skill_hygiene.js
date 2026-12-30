#!/usr/bin/env node
/**
 * check_skill_hygiene.js — 技能/提示词防劣化自动体检（零第三方依赖，Node 内置即可）。
 *
 * 只检查“实际注入/下发”的现行提示词，不替代独立语义审阅：
 *  - 清洁度：给项目项目负责人的提示词不写工单号、日期/可见版本号、发布或热加载状态、版本流水账；
 *    版本历史只留元数据与 CHANGELOG/登记，不写进正文；
 *  - 术语与事实：现行正文不得回退到已知错话（软纪律、硬性行为纪律、自验通过、
 *    schedule_edit 仅 update/delete、无暂停等）；
 *  - 关键语义：默认 SKILL 只讲 cluster_task 唯一入口（goal/doneWhen/boundary、
 *    single/batch/watch、auto/gated、session/subagent、owner 角色、两类协调产出、
 *    负责人原生 subagent/session_send/cluster_peer_send 分工、prompt.context 角色价值观）、
 *    独立验收默认、verifier JSON 契约、证据先行、只读默认/显式 writeScope、真人授权禁自签、
 *    停止理由、view/list 覆盖全部未终态任务、角色工具面如实；lead 手册口径与
 *    values-core 六条顺序同 values 手册一致，且价值观按角色预算下发；
 *  - 旧编排/名册词汇与旧长手册章节不得回到默认 SKILL；
 *  - 体量硬预算：SKILL 8700 bytes、values-core 默认输出 900 字符、各手册字节上限；
 *    自定义六条卡完整渲染另设 opt-in 上限 4000 字符（默认 900 绝不上调）；
 *  - 覆盖面：真实 createClusterTools / createPeerTools / workspace 工具与嵌套参数 description、
 *    standingRulesBlock()/standingRulesPromptBlock()、renderManual() 渲染结果（含渲染头）、valuesCoreBlock(defaultValuesCards())，
 *    以及 web/panel.js 与 lib/client.js 中价值观面板区域的可见字符串字面量（注释不算）。
 * 任一项不合规都阻断（exit 1）；预算告警也不是 advisory。
 *
 * 同时导出纯函数 checkSkillHygiene(input) 供单测对篡改文本/副本做负向验证。
 * 手册头里的 id/role/version 是账本/哈希用内部元数据，不渲染给项目项目负责人。
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseManual, renderManual } from "../lib/manuals.js";
import { LEAD_ALLOWED_TOOLS, NODE_DENIED_TOOLS } from "../lib/node-surface.js";
import { createPeerTools } from "../lib/peer-comm.js";
import { createPublicTools, PUBLIC_TOOL_NAMES } from "../lib/public-surface.js";
import { createTeamReportTools } from "../lib/team-report.js";
import {
  STANDING_RULES,
  STANDING_RULE_PRECEDENCE,
  STANDING_RULE_TITLE,
  standingRulesBlock,
  standingRulesPromptBlock,
} from "../lib/standing-rules.js";
import { createClusterTools } from "../lib/tools.js";
import { defaultValuesCards, valuesCoreBlock, valuesRoleBlock, VALUES_CORE_ITEMS, VALUES_FOR_ROLE, ROLE_VALUES_BUDGETS } from "../lib/values-core.js";
import { createWorkspaceToolDefinitions } from "../lib/workspace-tools.js";
import { persistentTeamAssignmentPrompt } from "../lib/engine.js";
import { narrowTaskParameters } from "../lib/role-tool-profile.js";
import { PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT } from "../lib/project-owner-goal-surface.js";

/** 硬预算（bytes）：默认 SKILL 一页卡上限 8700；旧长手册只留非默认参考，超限须删冗余。 */
export const SKILL_BYTES_LIMIT = 8700;
/** 公开 peer 工具顶层 description 上限（字符）：防内部实现细节/扫描器文案回弹。 */
export const PUBLIC_PEER_DESCRIPTION_CHARS_LIMIT = 300;
/** 项目负责人窄 cluster_task schema 的序列化长度上限（字符）：防全量工具参数回灌进负责人面。 */
export const OWNER_TASK_SCHEMA_CHARS_LIMIT = 6500;
/** 各内置手册字节上限：values ≤11500、lead ≤9000、executor ≤3500、verifier ≤4000，其余 ≤2500。 */
export const MANUAL_BYTES_LIMITS = Object.freeze({
  values: 11500,
  lead: 9000,
  planner: 9000,
  executor: 3500,
  verifier: 4000,
  integrator: 2500,
  "cell-leader": 2500,
  auditor: 2500,
  supervisor: 2500,
});
/** valuesCoreBlock() 输出字符上限：这是注入每个节点的常驻文本，不能灌整本手册。 */
export const VALUES_CORE_CHARS_LIMIT = 900;
/** 自定义六条卡完整渲染块的 opt-in 上限：仅 valuesCoreBlock(customCards)，不得回写默认 900。 */
export const VALUES_CORE_CUSTOM_CHARS_LIMIT = 4000;
/** 角色提示词里常驻红线短块（标题+原文两行）的字符上限：说明长尾只留面板/文档。 */
export const STANDING_RULES_PROMPT_CHARS_LIMIT = 200;
/** 价值观页保存边界（新文案）；空白忽略后逐字比较。旧「子代理提示词」/手抄转达口径另判负。 */
export const PANEL_VALUES_SCOPE_COPY = "保存后只影响之后新组装的各角色价值观上下文（在岗项目负责人、常驻 Leader、成员与节点按角色精选核心句生效）；已发出的提示词、历史证据与账本不改写。";
/** 价值观页 toolbar 与来源标签的必备可见文案（panel 与 client 都必须同步存在）。 */
export const PANEL_VALUES_REQUIRED_COPIES = Object.freeze([
  PANEL_VALUES_SCOPE_COPY,
  "编辑价值观",
  "保存价值观",
  "取消编辑",
  "恢复默认",
  "内置默认",
  "已自定义",
  "口径来源：内置 values 手册（values-core）",
  "口径来源：本机面板已保存的自定义价值观",
]);
/** 六条共同行为准则的规范顺序（与 values 手册 / values-core.js 同源；默认 SKILL 不再承载长课程）。 */
export const VALUES_CORE_ORDER = Object.freeze([
  "实事求是",
  "第一性原理",
  "向前一步·当责授权",
  "诚信守界",
  "勤俭可持续",
  "复盘进化",
]);
/** 各角色价值观短句矩阵（与 values-core.js VALUES_FOR_ROLE 同源；所有角色都含 facts + integrity）。 */
export const VALUES_ROLE_MATRIX = Object.freeze({
  projectOwner: Object.freeze(["facts", "first-principles", "ownership", "integrity", "frugality"]),
  leader: Object.freeze(["facts", "ownership", "integrity", "frugality", "retrospective"]),
  planner: Object.freeze(["facts", "first-principles", "ownership", "integrity"]),
  worker: Object.freeze(["facts", "integrity", "frugality"]),
  verifier: Object.freeze(["facts", "integrity"]),
  reduce: Object.freeze(["facts", "ownership", "integrity"]),
  supervisor: Object.freeze(["facts", "ownership", "integrity"]),
  auditor: Object.freeze(["facts", "integrity"]),
});
/** 必须存在的内置手册（缺一即阻断）。 */
export const REQUIRED_MANUALS = Object.freeze([
  "executor",
  "verifier",
  "integrator",
  "cell-leader",
  "lead",
  "auditor",
  "values",
  "supervisor",
  "planner",
]);
/** 手册头 role 合法值（与 lib/manuals.js MANUAL_ROLES 同源）。 */
export const MANUAL_ROLES = Object.freeze([
  "executor",
  "verifier",
  "integrator",
  "cell-leader",
  "lead",
  "auditor",
  "planner",
  "supervisor",
  "values",
]);

const BUDGET_HINT = "需删冗余/拆出按需材料，不能默默超预算";

function lineAt(text, index) {
  if (typeof index !== "number" || index < 0) return 1;
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

/** 规范化准则名称：去掉空白（SKILL 用「向前一步 · 当责授权」，规范名为「向前一步·当责授权」）。 */
function normName(name) {
  return String(name || "").replace(/\s+/g, "").trim();
}

/** 从 values 手册的「一页 6 条卡」表抽六条名称。 */
export function extractValuesManualNames(valuesText) {
  const src = String(valuesText || "");
  const start = src.indexOf("一页 6 条卡");
  if (start < 0) return [];
  const section = src.slice(start);
  const names = [];
  for (const m of section.matchAll(/^\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|/gm)) {
    if (Number(m[1]) >= 1 && Number(m[1]) <= 6) names.push(normName(m[2]));
  }
  return names;
}

/** 从 valuesCoreBlock() 输出抽六条名称（`N. 名称——正文`）。 */
export function extractBlockNames(block) {
  const names = [];
  for (const m of String(block || "").matchAll(/^\d+\.\s*(.+?)——/gm)) names.push(normName(m[1]));
  return names;
}

/**
 * 收集工具定义里所有 description（顶层 + 任意嵌套的参数 schema）。
 * 输入必须是 `createClusterTools(...)` 返回的真实定义，不是另维护的第二份文案。
 * entries: [{ file, text, kind: "tool"|"parameter" }]；file 带定义路径便于定位。
 */
export function collectToolDescriptionEntries(tools, sourceFile = "lib/tools.js") {
  const entries = [];
  if (!Array.isArray(tools)) return entries;
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    const name = String(tool.name || "(unnamed)");
    if (typeof tool.description === "string") {
      entries.push({ file: `${sourceFile}#${name}.description`, text: tool.description, kind: "tool" });
    }
    const seen = new WeakSet();
    const walk = (node, path) => {
      if (!node || typeof node !== "object" || seen.has(node)) return;
      seen.add(node);
      if (typeof node.description === "string") {
        entries.push({ file: `${sourceFile}#${name}.${path}.description`, text: node.description, kind: "parameter" });
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === "description" && typeof value === "string") continue;
        if (value && typeof value === "object") walk(value, `${path}.${key}`);
      }
    };
    walk(tool.parameters, "parameters");
  }
  return entries;
}

function skipQuotedLiteral(source, start, end) {
  const quote = source[start];
  let i = start + 1;
  while (i < end) {
    const ch = source[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    if (quote === "`" && ch === "$" && source[i + 1] === "{") {
      i = skipTemplateExpression(source, i + 2, end);
      continue;
    }
    i += 1;
  }
  return end;
}

function skipTemplateExpression(source, start, end) {
  let depth = 1;
  let i = start;
  while (i < end && depth > 0) {
    const ch = source[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipQuotedLiteral(source, i, end);
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i + 2);
      i = nl < 0 || nl >= end ? end : nl + 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const close = source.indexOf("*/", i + 2);
      i = close < 0 || close + 2 > end ? end : close + 2;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    i += 1;
  }
  return i;
}

function decodeStringEscape(next) {
  if (next === "n") return "\n";
  if (next === "r") return "\r";
  if (next === "t") return "\t";
  return next === undefined ? "" : next;
}

/** 提取一段 JS 源码里的字符串字面量（跳过注释；模板插值不当作文本）。 */
export function extractStringLiterals(source, from = 0, to = undefined) {
  const text = String(source ?? "");
  const end = Math.min(typeof to === "number" ? to : text.length, text.length);
  const out = [];
  let i = Math.max(0, from);
  while (i < end) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 || nl >= end ? end : nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close < 0 || close + 2 > end ? end : close + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const start = i;
      let buf = "";
      let j = i + 1;
      if (ch === "`") {
        while (j < end) {
          const c = text[j];
          if (c === "\\") {
            buf += decodeStringEscape(text[j + 1]);
            j += 2;
            continue;
          }
          if (c === "`") {
            j += 1;
            break;
          }
          if (c === "$" && text[j + 1] === "{") {
            j = skipTemplateExpression(text, j + 2, end);
            buf += " ";
            continue;
          }
          buf += c;
          j += 1;
        }
      } else {
        while (j < end) {
          const c = text[j];
          if (c === "\\") {
            buf += decodeStringEscape(text[j + 1]);
            j += 2;
            continue;
          }
          if (c === ch) {
            j += 1;
            break;
          }
          buf += c;
          j += 1;
        }
      }
      out.push({ text: buf, index: start });
      i = j;
      continue;
    }
    i += 1;
  }
  return out;
}

/**
 * 价值观页/常驻红线在 panel.js 与 lib/client.js 中的源码区域（client 是 panel 的生成物）。
 * 只抽这些区域的字符串字面量，不扫整文件（注释和数据字段/类名不是可见文案）。
 */
const PANEL_COPY_REGIONS = Object.freeze([
  { name: "values-constants", start: "var VALUES_PANEL = [", end: "var STATUS_LABELS =" },
  { name: "values-ui", start: "function defaultValuesItems()", end: "function renderResources()" },
  { name: "standing-rule-constants", start: "var STANDING_RULE = {", end: "var VALUES_PANEL = [" },
]);

/** 返回 { entries:[{text,line,region}], missing:[区域名] }。缺区域必须报覆盖失败，不能静默跳过。 */
export function extractPanelVisibleCopy(source) {
  const text = String(source ?? "");
  const entries = [];
  const missing = [];
  for (const region of PANEL_COPY_REGIONS) {
    const start = text.indexOf(region.start);
    const end = start >= 0 ? text.indexOf(region.end, start + region.start.length) : -1;
    if (start < 0 || end < 0) {
      missing.push(region.name);
      continue;
    }
    for (const literal of extractStringLiterals(text, start, end)) {
      entries.push({ text: literal.text, line: lineAt(text, literal.index), region: region.name });
    }
  }
  return { entries, missing };
}

/** 去掉 JS 注释（保留字符串与模板内容）用于检查可见代码是否引用内部元数据。 */
function stripJsComments(source) {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i + 2);
      if (nl < 0) break;
      out += "\n";
      i = nl + 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const close = source.indexOf("*/", i + 2);
      i = close < 0 ? source.length : close + 2;
      out += " ";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const after = skipQuotedLiteral(source, i, source.length);
      out += source.slice(i, after);
      i = after;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 去掉 `.setAttribute(...)` 调用（非 visible 的 data-* 属性不算泄漏），留下真正可见的拼接。 */
function stripSetAttributeCalls(code) {
  let out = "";
  let i = 0;
  while (i < code.length) {
    const at = code.indexOf(".setAttribute(", i);
    if (at < 0) {
      out += code.slice(i);
      break;
    }
    out += code.slice(i, at);
    let j = at + ".setAttribute(".length;
    let depth = 1;
    while (j < code.length && depth > 0) {
      const ch = code[j];
      if (ch === '"' || ch === "'" || ch === "`") {
        j = skipQuotedLiteral(code, j, code.length);
        continue;
      }
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      j += 1;
    }
    i = j;
  }
  return out;
}

function sameOrder(actual, expected) {
  return actual.length === expected.length && actual.every((name, i) => name === expected[i]);
}

const FORBIDDEN_TERMS = [
  { code: "TERM_RETIRED_ROLE_TITLE", re: new RegExp("\\b\\u0043\\u0045\\u004f\\b|\\u9996\\u5e2d\\u6267\\u884c\\u5b98|\\u6267\\u884c\\u957f"), message: "面向人类的可见称谓统一为「项目负责人」，不得回退旧称谓；内部 projectOwner 标识/工具名/字段不属于可见文案" },
  { code: "TERM_SOFT_DISCIPLINE", re: /软纪律/, message: "禁用「软纪律」，统一为「行为纪律（必须遵守，非自动硬闸门）」" },
  { code: "TERM_HARD_DISCIPLINE", re: /硬性行为纪律/, message: "禁用「硬性行为纪律」，统一为「行为纪律」" },
  { code: "TERM_SOFT_CONSTRAINT_DISCIPLINE", re: /纪律[（(][^）)\n]{0,8}软约束|(?:工作|行为)纪律[^。\n]{0,12}软约束|软约束[^。\n]{0,8}纪律/, message: "纪律不得称「软约束/工作纪律（软约束）」，统一为「行为纪律（必须遵守；非工具自动硬闸门）」" },
  { code: "TERM_SELF_VERIFY_PASS", re: /自验通过\s*[（(]\s*非独立验收\s*[）)]/, message: "禁用「自验通过（非独立验收）」：独立 verifier 自动复核通过才记 verified，任何自验都不构成独立验收" },
  { code: "FACT_SCHEDULE_NO_PAUSE", re: /(?:没有|无|不含|缺少|不支持)\s*(?:暂停|pause)/i, message: "不得写「无暂停/没有暂停动作/不支持暂停」；action 只有 update|delete，暂歇用 active:false、恢复用 active:true" },
  { code: "FACT_SCHEDULE_PAUSE_RESUME_ACTION", re: /update\s*\/\s*pause\s*\/\s*resume\s*\/\s*delete|(?:支持|包含|包括|提供|有)\s*[^。\n]{0,14}?(?:pause|resume)\s*(?:action|动作|\/)/i, message: "宿主 schedule_edit 的 action 只有 update|delete，不存在 pause/resume action；暂停/恢复用 active:false/true" },
];
/** 默认 SKILL 的结构性防回退：旧编排/名册词汇与旧长手册课程不得回灌。 */
const SKILL_FORBIDDEN_TERMS = [
  {
    code: "SKILL_CARRIER_VOCABULARY",
    re: /\bcampaign\b|\btopolog(?:y|ies)\b|\bpresets?\b|\bteamSize\b|\bnodeKind\b|\bverify\s*:\s*false\b|\blead-self\b|\bcluster_accept\b|\bcluster_deliver\b|\bduty\b|\bscorecard\b|七\s*拓扑|四预设/i,
    message: "默认 SKILL 只写任务构型/管理方式/执行实体/协调产出，不得回灌旧 campaign、拓扑/预设、名册官职或 verify:false；delivered 与 accepted 是当前必须区分的两个状态",
  },
  {
    code: "SKILL_OLD_MANUAL_SECTIONS",
    re: /##\s*0\.2\s*价值观|##\s*0\.3\s*项目负责人自我管理|§0\.1a|经营审查|带人提纲|5–10 分钟带人培训|六条行为准则|自验完成·非独立验收|软纪律|硬性行为纪律/,
    message: "默认 SKILL 只留一页卡；旧价值观课程/自我管理长文/经营审查/自验口径移到非默认参考",
  },
];
/**
 * 只扫默认 SKILL 的严格错词：报错回执字段不得写成 nextAction.text / error.code，
 * 也不得把价值观注入写成 prompt.context 内部术语（工具 description 自身仍可用 nextAction.text）。
 */
const SKILL_STRICT_FORBIDDEN_TERMS = [
  {
    code: "SKILL_RECEIPT_FIELD_FORBIDDEN",
    re: /\bnextAction\.text\b|\berror\.code\b/,
    message: "默认 SKILL 不写 nextAction.text / error.code；报错看回执里的 code、field=…（有值时）与「下一步」",
  },
  {
    code: "SKILL_INTERNAL_INJECTION_TERM",
    re: /\bprompt\.context\b/,
    message: "默认 SKILL 不写 prompt.context 内部注入术语；价值观短句由插件按角色自动注入，派工不手抄",
  },
];
function scanForbidden(lines, file, add, severity) {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    for (const rule of FORBIDDEN_TERMS) {
      if (rule.re.test(line)) {
        add(severity, rule.code, file, i + 1, rule.message);
      }
    }
  }
}
function scanSkillForbidden(lines, file, add, severity) {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    for (const rule of SKILL_FORBIDDEN_TERMS) {
      if (rule.re.test(line)) add(severity, rule.code, file, i + 1, rule.message);
    }
    for (const rule of SKILL_STRICT_FORBIDDEN_TERMS) {
      if (rule.re.test(line)) add(severity, rule.code, file, i + 1, rule.message);
    }
  }
}
/** 其他默认角色卡/基线/工具面：只扫旧载体词汇，不把 values 的合法价值观课程短语当旧 SKILL 长课。 */
function scanCarrierVocabulary(lines, file, add, severity) {
  const rule = SKILL_FORBIDDEN_TERMS[0];
  for (let i = 0; i < lines.length; i += 1) {
    if (rule.re.test(lines[i] || "")) add(severity, rule.code, file, i + 1, rule.message);
  }
}

/** 在一段文本中找所有匹配的起始下标并返回行号（用于语义缺失定位）。 */
function findIndexLine(text, needle) {
  const at = typeof needle === "string" ? text.indexOf(needle) : (needle.exec(text)?.index ?? -1);
  return at < 0 ? 1 : lineAt(text, at);
}

/**
 * 纯函数体检：input = { skill, reference, manuals, publicTools, leadAllowedTools, nodeDeniedTools, ... }
 * 所有文本均为 UTF-8 字符串。返回 { ok, findings, versions, sizes, summary }。
 */
export function checkSkillHygiene(input = {}) {
  const findings = [];
  const add = (severity, code, file, line, message) => {
    findings.push({ severity, code, file, line: line || 1, message });
  };
  const skill = String(input.skill ?? "");
  const manuals = input.manuals && typeof input.manuals === "object" ? input.manuals : {};
  const valuesCore = String(input.valuesCore ?? "");
  const valuesCoreBlock = String(input.valuesCoreBlock ?? "");
  const runtimeInfo = String(input.runtimeInfo ?? "");
  const readme = String(input.readme ?? "");
  const panel = String(input.panel ?? "");
  const client = String(input.client ?? "");
  const reference = String(input.reference ?? "");
  const promptCraftSkill = String(input.promptCraftSkill ?? "");
  const promptCraftReferences = input.promptCraftReferences && typeof input.promptCraftReferences === "object"
    ? input.promptCraftReferences
    : {};
  const runtimeSources = input.runtimeSources && typeof input.runtimeSources === "object" ? input.runtimeSources : {};
  const runtimeSourceFiles = Object.keys(runtimeSources);

  // 渲染后的手册（含 renderManual 的渲染头）才是实际下发给项目项目负责人的文本；
  // raw 头只作内部元数据校验。调用方没给 renderedManuals 时用真实 parse/render 现算。
  // loadRepoHygieneInput() 不预填 renderedManuals：RAW 手册被篡改后必须从新 raw 重算；
  // renderedManuals 只作为纯函数测试注入（模拟 renderManual 行为回归）。
  const renderedInput = input.renderedManuals && typeof input.renderedManuals === "object" ? input.renderedManuals : {};
  const renderedManuals = {};
  for (const [id, raw] of Object.entries(manuals)) {
    const given = renderedInput[id];
    if (typeof given === "string" && given.length > 0) {
      renderedManuals[id] = given;
      continue;
    }
    const parsed = parseManual(String(raw ?? ""), { id });
    if (parsed.ok && parsed.manual) renderedManuals[id] = renderManual(parsed.manual);
    else renderedManuals[id] = `## 角色手册\n${String(raw ?? "").replace(/^\s*<!--\s*manual:[\s\S]*?-->\s*/, "")}`;
  }

  // 真实工具定义（createClusterTools + createPeerTools + workspace 工具）的 description 全量输入。
  const toolDefinitions = Array.isArray(input.tools) ? input.tools : [];
  const workspaceToolDefinitions = Array.isArray(input.workspaceTools) ? input.workspaceTools : [];
  const peerToolDefinitions = Array.isArray(input.peerTools) ? input.peerTools : [];
  const publicToolDefinitions = Array.isArray(input.publicTools) ? input.publicTools : [];
  const teamReportToolDefinitions = Array.isArray(input.teamReportTools) ? input.teamReportTools : [];
  const teamAssignmentPrompt = String(input.teamAssignmentPrompt ?? "");
  const clusterToolEntries = collectToolDescriptionEntries(toolDefinitions, "lib/tools.js");
  const workspaceToolEntries = collectToolDescriptionEntries(workspaceToolDefinitions, "lib/workspace-tools.js");
  const peerToolEntries = collectToolDescriptionEntries(peerToolDefinitions, "lib/peer-comm.js");
  const publicToolEntries = collectToolDescriptionEntries(publicToolDefinitions, "lib/public-surface.js");
  const teamReportToolEntries = collectToolDescriptionEntries(teamReportToolDefinitions, "lib/team-report.js");
  const toolDescriptionEntries = [...clusterToolEntries, ...workspaceToolEntries, ...peerToolEntries];
  const standingRulesText = String(input.standingRulesBlock ?? "");
  const standingRulesPrompt = String(input.standingRulesPromptBlock ?? "");
  const ownerBaseline = String(input.ownerManagementBaseline ?? "");
  const customValuesBlock = String(input.valuesCoreCustomBlock ?? "");
  const roleValuesInput = input.valuesRoleBlocks && typeof input.valuesRoleBlocks === "object" ? input.valuesRoleBlocks : null;
  const roleValuesBlocks = {};
  for (const role of Object.keys(VALUES_FOR_ROLE)) {
    const given = roleValuesInput?.[role];
    if (typeof given === "string" && given.length > 0) roleValuesBlocks[role] = given;
  }

  // 新覆盖的输入缺了必须阻断：否则「可选 input」被省略会静默退化为零覆盖。
  if (toolDefinitions.length === 0) {
    add("P1", "COVERAGE_TOOLS_MISSING", "lib/tools.js", 1, "未提供 createClusterTools 返回的真实工具定义，工具 description 覆盖为空");
  } else if (clusterToolEntries.length === 0) {
    add("P1", "COVERAGE_TOOLS_MISSING", "lib/tools.js", 1, "createClusterTools 工具定义缺 description，工具文案覆盖为空");
  } else if (!clusterToolEntries.some((entry) => entry.kind === "parameter")) {
    add("P1", "COVERAGE_TOOL_PARAMETERS_MISSING", "lib/tools.js", 1, "createClusterTools 工具定义未收集到任何嵌套参数 description，参数文案覆盖为空");
  }
  if (peerToolDefinitions.length === 0) {
    add("P1", "COVERAGE_PEER_TOOLS_MISSING", "lib/peer-comm.js", 1, "未提供 createPeerTools 返回的真实工具定义，peer 工具 description 覆盖为空");
  } else if (peerToolEntries.length === 0) {
    add("P1", "COVERAGE_PEER_TOOLS_MISSING", "lib/peer-comm.js", 1, "createPeerTools 工具定义缺 description，peer 工具文案覆盖为空");
  } else if (!peerToolEntries.some((entry) => entry.kind === "parameter")) {
    add("P1", "COVERAGE_PEER_TOOL_PARAMETERS_MISSING", "lib/peer-comm.js", 1, "createPeerTools 工具定义未收集到任何嵌套参数 description，peer 参数文案覆盖为空");
  }
  if (teamReportToolDefinitions.length === 0) {
    add("P1", "COVERAGE_TEAM_REPORT_TOOLS_MISSING", "lib/team-report.js", 1, "未提供 createTeamReportTools 返回的真实工具定义，常驻团队汇报文案覆盖为空");
  } else if (teamReportToolEntries.length === 0) {
    add("P1", "COVERAGE_TEAM_REPORT_TOOLS_MISSING", "lib/team-report.js", 1, "createTeamReportTools 工具定义缺 description，常驻团队汇报文案覆盖为空");
  }
  if (!teamAssignmentPrompt) {
    add("P1", "COVERAGE_TEAM_ASSIGNMENT_PROMPT_MISSING", "lib/engine.js", 1, "未提供 persistentTeamAssignmentPrompt 的真实输出，常驻团队交办提示词覆盖为空");
  }
  if (publicToolDefinitions.length === 0) {
    add("P1", "COVERAGE_PUBLIC_TOOLS_MISSING", "lib/public-surface.js", 1, "未提供 createPublicTools 返回的真实公开工具定义，默认工具面覆盖为空");
  } else if (publicToolEntries.length === 0) {
    add("P1", "COVERAGE_PUBLIC_TOOLS_MISSING", "lib/public-surface.js", 1, "createPublicTools 工具定义缺 description，公开工具描述覆盖为空");
  } else if (!sameOrder(publicToolDefinitions.map((tool) => tool.name), PUBLIC_TOOL_NAMES)) {
    add("P1", "PUBLIC_TOOL_SET_DRIFT", "lib/public-surface.js", 1, `公开工具集须严格为 ${PUBLIC_TOOL_NAMES.join("/")}`);
  }
  {
    const taskTool = toolDefinitions.find((tool) => tool && tool.name === "cluster_task");
    const teamIdText = taskTool?.parameters?.properties?.teamId?.description;
    if (typeof teamIdText !== "string" || !teamIdText.trim()) {
      add("P1", "COVERAGE_TASK_TEAMID_DESCRIPTION_MISSING", "lib/tools.js", 1, "cluster_task.teamId 缺真实参数说明，无法核对团队汇报可见范围");
    } else if (!/团队汇报仅[^。；\n]{0,40}sponsor[^。；\n]{0,30}(?:项目负责人)?会话可读/.test(teamIdText)) {
      add("P1", "SEMANTIC_TEAM_REPORT_SPONSOR_SCOPE", "lib/tools.js", 1, "teamId 说明须写明团队汇报仅招聘该团队的 sponsor 项目负责人会话可读");
    }
  }
  // ---- 公开 peer 工具 description 硬预算（防内部实现长文回弹）----
  const publicPeerDescriptionChars = {};
  for (const name of ["cluster_peer_send", "cluster_peers"]) {
    const tool = publicToolDefinitions.find((item) => item && item.name === name);
    const description = typeof tool?.description === "string" ? tool.description : "";
    publicPeerDescriptionChars[name] = description.length;
    if (!description.trim()) {
      add("P1", "COVERAGE_PUBLIC_PEER_DESCRIPTION_MISSING", "lib/public-surface.js", 1, `公开工具 ${name} 缺顶层 description，无法核对 peer 描述预算`);
    } else if (description.length > PUBLIC_PEER_DESCRIPTION_CHARS_LIMIT) {
      add(
        "P2",
        "BUDGET_PUBLIC_PEER_DESCRIPTION",
        `lib/public-surface.js#${name}.description`,
        1,
        `${name} 顶层 description ${description.length}/${PUBLIC_PEER_DESCRIPTION_CHARS_LIMIT} 字符超硬预算；回填内部实现细节/扫描器文案须删冗余`,
      );
    }
  }
  // ---- 项目负责人窄 cluster_task schema 硬预算与参数面防回弹 ----
  const ownerTaskSchemaActions = ["plan", "start", "list", "view", "report", "stop", "resume"];
  const clusterTaskBase = toolDefinitions.find((tool) => tool && tool.name === "cluster_task");
  let ownerTaskSchemaChars = null;
  if (!clusterTaskBase?.parameters) {
    add("P1", "COVERAGE_OWNER_TASK_SCHEMA_MISSING", "lib/tools.js", 1, "未找到 cluster_task 基础 parameters，无法核对项目负责人窄 schema");
  } else {
    const narrowed = narrowTaskParameters(clusterTaskBase.parameters, ownerTaskSchemaActions, "projectOwner");
    ownerTaskSchemaChars = JSON.stringify(narrowed).length;
    if (ownerTaskSchemaChars > OWNER_TASK_SCHEMA_CHARS_LIMIT) {
      add(
        "P2",
        "BUDGET_OWNER_TASK_SCHEMA",
        "lib/role-tool-profile.js",
        1,
        `项目负责人窄 cluster_task schema ${ownerTaskSchemaChars}/${OWNER_TASK_SCHEMA_CHARS_LIMIT} 字符超硬预算；不得把 Leader/成员参数回填到负责人面`,
      );
    }
    const actionDescription = String(narrowed?.properties?.action?.description ?? "");
    if (/next=|complete=/.test(actionDescription)) {
      add("P1", "OWNER_TASK_ACTION_DESCRIPTION_DRIFT", "lib/role-tool-profile.js", 1, "项目负责人窄 cluster_task 的 action 描述不得出现 next= 或 complete=（负责人不直接 next/complete）");
    }
    const ownerProps = narrowed?.properties && typeof narrowed.properties === "object" ? Object.keys(narrowed.properties) : [];
    const leakedOwnerProps = ["claimId", "result", "summary", "changedFiles"].filter((key) => ownerProps.includes(key));
    if (leakedOwnerProps.length > 0) {
      add(
        "P1",
        "OWNER_TASK_SCHEMA_FORBIDDEN_PROPERTY",
        "lib/role-tool-profile.js",
        1,
        `项目负责人窄 cluster_task schema 不得暴露 Leader/成员动作参数：${leakedOwnerProps.join("、")}`,
      );
    }
  }
  if (!reference.trim()) {
    add("P1", "COVERAGE_REFERENCE_MISSING", "skill/agent-cluster/reference/full-manual.md", 1, "未提供非默认参考文件的输入，无法确认旧长手册正文已物理删除");
  }
  if (!standingRulesText) {
    add("P1", "COVERAGE_STANDING_RULES_MISSING", "lib/standing-rules.js", 1, "未提供 standingRulesBlock() 的真实输出");
  }
  if (!standingRulesPrompt) {
    add("P1", "COVERAGE_STANDING_RULES_PROMPT_MISSING", "lib/standing-rules.js", 1, "未提供 standingRulesPromptBlock() 的真实输出");
  }
  if (!ownerBaseline) {
    add("P1", "COVERAGE_OWNER_BASELINE_MISSING", "lib/project-owner-goal-surface.js", 1, "未提供项目负责人管理基线的真实输出");
  }
  if (!customValuesBlock) {
    add("P1", "COVERAGE_VALUES_CUSTOM_MISSING", "lib/values-core.js", 1, "未提供 valuesCoreBlock(defaultValuesCards()) 的完整渲染块");
  }
  if (!roleValuesInput || Object.keys(VALUES_FOR_ROLE).some((role) => typeof roleValuesBlocks[role] !== "string")) {
    add("P1", "COVERAGE_VALUES_ROLE_CONTEXTS_MISSING", "lib/values-core.js", 1, "未提供 valuesRoleBlock() 的当前角色上下文块，项目负责人/Leader/成员的角色价值观上下文覆盖为空");
  }
  // ---- 手册头：id=文件名、role 合法、version 存在 ----
  const manualVersions = {};
  for (const id of REQUIRED_MANUALS) {
    if (typeof manuals[id] !== "string") {
      add("P0", "MANUAL_MISSING", `skill/manuals/${id}.md`, 1, `缺少内置手册 ${id}.md`);
    }
  }
  for (const [id, raw] of Object.entries(manuals)) {
    const text = String(raw ?? "");
    const file = `skill/manuals/${id}.md`;
    const m = /^<!--\s*manual:\s*([^>]+?)\s*-->/m.exec(text);
    if (!m) {
      add("P1", "MANUAL_HEADER_INVALID", file, 1, "缺少合法头 `<!-- manual: id=… role=… version=… -->`");
      continue;
    }
    const fields = {};
    for (const part of m[1].split(/\s+/)) {
      const eq = part.indexOf("=");
      if (eq > 0) fields[part.slice(0, eq)] = part.slice(eq + 1);
    }
    const headLine = lineAt(text, m.index);
    if (fields.id !== id) {
      add("P1", "MANUAL_ID_MISMATCH", file, headLine, `手册头 id=${fields.id || "空"} 与文件名 ${id}.md 不一致`);
    }
    if (!MANUAL_ROLES.includes(fields.role || "")) {
      add("P1", "MANUAL_ROLE_INVALID", file, headLine, `手册头 role=${fields.role || "空"} 非法（合法：${MANUAL_ROLES.join("/")}）`);
    }
    if (!/^\d+$/.test(fields.version || "")) {
      add("P1", "MANUAL_VERSION_MISSING", file, headLine, "手册头 version 缺失或非数字");
    } else {
      manualVersions[id] = Number(fields.version);
    }
  }
  // ---- 内部版本元数据（不要求出现在项目负责人提示词里）----
  const skillFile = "skill/agent-cluster/SKILL.md";
  const runtimeVer = /export const SKILL_VERSION\s*=\s*"(\d+)"/.exec(runtimeInfo);
  if (!runtimeVer) add("P1", "VERSION_RUNTIME_MISSING", "lib/runtime-info.js", 1, "未找到 `export const SKILL_VERSION = \"N\"`");
  const skillVersion = runtimeVer ? Number(runtimeVer[1]) : null;
  const coreVer = /export const VALUES_CORE_VERSION\s*=\s*"([^"]+)"/.exec(valuesCore);
  if (!coreVer) add("P1", "VALUES_CORE_VERSION_MISSING", "lib/values-core.js", 1, "未找到 `export const VALUES_CORE_VERSION = \"…\"`");
  const readmeLines = readme.split("\n");

  // ---- 提示词清洁度：只写给项目项目负责人当下可执行的信息 ----
  const noiseRules = [
    { code: "PROMPT_NOISE_WORKSHOP", re: /\bW\d+\b/, message: "提示词不写工单编号 Wxx（内部追溯留 CHANGELOG/PROGRESS）" },
    { code: "PROMPT_NOISE_DATE", re: /(?<!\d)20\d{2}-\d{2}-\d{2}(?:\.\d+)?(?!\d)/, message: "提示词不写日期版本或日期流水账" },
    { code: "PROMPT_NOISE_VERSION", re: /(?<![A-Za-z0-9_-])v\d+(?:[–-]v?\d+)?(?![A-Za-z0-9_])/, message: "提示词不写可见版本号 vN（内部版本只留元数据/账本；产品模型 id 内的版本片段不算）" },
    { code: "PROMPT_NOISE_RELEASE_STATUS", re: /尚未热加载|未热加载|当前已加载版本|登记状态|当前版本已知缺口|历史见 §18/, message: "提示词不写发布/热加载/登记等部署状态" },
    { code: "PROMPT_NOISE_INTERNAL_ID", re: /(?<![A-Za-z0-9_])id\s*=\s*(?:[A-Za-z0-9_][A-Za-z0-9_-]*)?/, message: "提示词不写内部 id 元数据（id 只留源码/账本）" },
  ];
  // 常驻团队交办 prompt 与汇报工具是面向 Leader 的现行文案：不得泄露内部实现细节/存储/路由。
  const implementationNoiseRules = [
    {
      code: "PROMPT_NOISE_INTERNAL_IMPL",
      re: /team-reports\.jsonl|team-assignment-receipts\.jsonl|teams\.jsonl|engine\.steerSession|\bsteerSession\b|(?<![A-Za-z])campaign(?![A-Za-z])|(?<![A-Za-z])ledger(?![A-Za-z])|exec\.agent\.sessionId|sponsorSessionId/,
      message: "提示词/工具 description 不写内部存储、账本、投递实现或会话字段名",
    },
    {
      code: "PROMPT_NOISE_INTERNAL_PATH",
      re: /(?:^|[\s（(])(?:lib|web|tests|scripts)\/[A-Za-z0-9_./-]+/,
      message: "提示词/工具 description 不写内部代码路径",
    },
  ];
  // 已修正的旧口径/旧字段不得回流到任何现行提示词面（不扫非默认参考归档）。
  const stalePromptRules = [
    {
      code: "STALE_OWNER_FIVE_MINUTE_SELF_SERVICE",
      re: /简单且预计 5 分钟内能做完的活可自己直接做完|收到在岗提醒或负责人自检先停手|没有亲办例外|自办窗口已用完|都不是例外/,
      message: "项目负责人不得回到“5 分钟亲办/无例外/收到提醒先停手”旧口径；按执行成果边界与一步动作范围判断",
    },
    {
      code: "STALE_BOUNDARY_MAXWALLMS",
      re: /\bmaxWallMs\b/,
      message: "公开交办边界用 writeScope/maxTokens/deadlineAt；不得把内部预算名 maxWallMs 写成公开字段",
    },
    {
      code: "STALE_PROJECT_CARD_PRECHECK",
      re: /先查项目卡|先核对项目卡|交接或新阶段先查|回读项目首页|项目首页\/工作台|项目首页回读/,
      message: "northStar/funnel 的 agent 可达入口是 report 成功回执的当前值；不得要求先查项目卡或回读只读工作台",
    },
    {
      code: "STALE_TEAM_SIZE_OLD",
      re: /每队\s*4\s*worker|不超过项目\s*5\s*队/,
      message: "团队容量按当前口径：项目默认最多 5 支 active/draining 且项目可调，每队 maxWorkers 1..64 是结构上限而非并行配额",
    },
    {
      code: "STALE_REPORT_LEADER_ONLY",
      re: /仅常驻(?:团队)? ?Leader ?使用|常驻团队 Leader 使用|只供项目负责人与常驻(?:团队)? ?Leader|kind\/text（常驻(?:团队)? ?Leader）/,
      message: "report 文字汇报按真实角色可用（项目负责人、常驻 Leader、reduce、supervisor、auditor），verifier 不持有集群治理工具；不得误限为仅 Leader",
    },
    {
      code: "STALE_COMPLETE_EVIDENCE_ALWAYS",
      re: /`?complete`?[^\n]{0,24}必须带[^\n]{0,50}delivered\|blocked\|released[^\n]{0,20}与证据/,
      message: "complete 的 evidence 只对 delivered 必填；blocked 需非空 summary，released 不需 evidence",
    },
    {
      code: "STALE_PLANNER_NORTHSTAR_READ",
      re: /^\s*-\s*人类真正关心的 northStar、关键指标和漏斗。\s*$/,
      message: "规划团队不能直接读项目卡；northStar/关键指标/漏斗只从交办输入取，未提供向项目负责人要",
    },
    {
      code: "STALE_PLAN_WAITING",
      re: /等引擎接通|待引擎接通|引擎尚未提供[^\n]*接口|等[^\n]{0,12}接通[^\n]{0,12}再/,
      message: "plan/start(planId) 当前不可用时不得给出等待未来接通或反复重试的指示",
    },
    {
      code: "STALE_LEAD_AUDITOR_VIEW_ONLY",
      re: /verifier\/auditor\s*只有\s*`?view\/report`?/,
      message: "auditor 有 list/view/report；不得把 verifier 与 auditor 合并写成只有 view/report",
    },
    {
      code: "STALE_ERROR_FIELDS",
      re: /`error\.(?:code|field|nextAction)(?:\.|\b)|error\.(?:code|field|nextAction)/,
      message: "报错回执字段是 code/field/error/nextAction.text；不得把 error.code/error.field/error.nextAction 写成现行读法",
    },
    {
      code: "STALE_OWNER_NO_SUBAGENT",
      re: /项目负责人不调用\s*`?subagent`?|`?subagent`?\s*仅团队\s*Leader|只(?:用|使用)四件治理工具与原生\s*session|子代理只由\s*Leader/,
      message: "原生 subagent 默认工作区可写并只带干活工具（不含治理/管理件）；需正式入账与独立验收的任务走 cluster_task",
    },
    {
      code: "STALE_OWNER_SESSION_SEND",
      re: /负责人不(?:能|得|可)(?:用|使用|调用)\s*`?session_send`?|session_send[^\n]{0,20}(?:仅|只)(?:给|供|用于)非负责人|不得用\s*`?session_send`?/,
      message: "负责人与非集群治理 active peer 普通会话/已知 sessionId 会话沟通正向使用 session_send（配 session_list）；不得写旧禁令",
    },
    {
      code: "STALE_VALUES_TRANSMIT",
      re: /原样(?:带上|放进|转达)|每个成员\s*prompt\s*必须原样|原生成员由\s*lead\s*转达|5–10\s*分钟|带人短训|宣贯/,
      message: "价值观由插件经 prompt.context 按角色注入短句；不得要求负责人/Leader 手抄价值观或做 5–10 分钟短训",
    },
    {
      code: "STALE_VERIFIER_REPORT",
      re: /用\s*`?report`?\s*提交复核|可用\s*`?cluster_task`?\s*的\s*`?view`?、`?report`?[^\n]{0,20}(?:提交复核|只读证据并提交)|禁用\s*`?\{type,\s*ref,\s*note\}/,
      message: "verifier 只读核对，结论由最终回复唯一一个 json 代码块（pass/evidence/checks）交付；不得教它调 cluster_task/report，也不得禁用 {type,ref,note} 证据条目",
    },
  ];
  const scanStalePrompt = (text, file) => {
    const lines = String(text ?? "").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      for (const rule of stalePromptRules) {
        if (rule.re.test(lines[i])) add("P1", rule.code, file, i + 1, rule.message);
      }
    }
  };
  // 运行时 nextAction/错误文案同样面向 agent，不能把等待未来能力或内部预算名当公开口径。
  const runtimeStaleRules = [
    {
      code: "RUNTIME_NO_WAITING_PROMISE",
      re: /等引擎接通|待引擎接通|引擎尚未提供[^\n]*接口|等[^\n]{0,12}接通[^\n]{0,12}再/,
      message: "运行时 nextAction/错误文案只写当前能力与当前替代，不得承诺等待未来接通",
    },
    {
      code: "RUNTIME_INTERNAL_BUDGET_NAME",
      re: /（maxWallMs\s*硬上限）|maxWallMs\s*硬墙/,
      message: "面向 agent 的运行时可见文案用「墙钟硬上限/墙钟」，内部预算字段名 maxWallMs 只留结构化数据与契约",
    },
  ];
  for (const [file, text] of Object.entries(runtimeSources)) {
    const lines = String(text ?? "").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (/^\s*(?:\/\/|\/\*|\*)/.test(lines[i])) continue;
      for (const rule of runtimeStaleRules) {
        if (rule.re.test(lines[i])) add("P1", rule.code, file, i + 1, rule.message);
      }
    }
  }
  const scanPromptNoise = (text, file) => {
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      for (const rule of noiseRules) {
        if (rule.re.test(lines[i])) add("P1", rule.code, file, i + 1, rule.message);
      }
    }
  };
  const scanImplementationNoise = (text, file, sourceLabel) => {
    scanPromptNoise(text, file);
    const lines = String(text).split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      for (const rule of implementationNoiseRules) {
        if (rule.re.test(lines[i])) add("P1", rule.code, file, i + 1, `${rule.message}（${sourceLabel}）`);
      }
    }
  };
  scanPromptNoise(skill, skillFile);
  for (const [id, rendered] of Object.entries(renderedManuals)) {
    scanPromptNoise(rendered, `skill/manuals/${id}.md`);
  }
  scanPromptNoise(valuesCoreBlock, "lib/values-core.js");
  scanPromptNoise(customValuesBlock, "lib/values-core.js");
  for (const [role, block] of Object.entries(roleValuesBlocks)) {
    scanPromptNoise(block, `lib/values-core.js#valuesRoleBlock(${role})`);
  }
  scanPromptNoise(standingRulesText, "lib/standing-rules.js");
  scanPromptNoise(standingRulesPrompt, "lib/standing-rules.js#standingRulesPromptBlock");
  scanPromptNoise(ownerBaseline, "lib/project-owner-goal-surface.js#management-baseline");
  scanStalePrompt(skill, skillFile);
  for (const [id, rendered] of Object.entries(renderedManuals)) {
    scanStalePrompt(rendered, `skill/manuals/${id}.md`);
  }
  scanStalePrompt(valuesCoreBlock, "lib/values-core.js");
  scanStalePrompt(customValuesBlock, "lib/values-core.js");
  for (const [role, block] of Object.entries(roleValuesBlocks)) {
    scanStalePrompt(block, `lib/values-core.js#valuesRoleBlock(${role})`);
  }
  scanStalePrompt(standingRulesText, "lib/standing-rules.js");
  scanStalePrompt(standingRulesPrompt, "lib/standing-rules.js#standingRulesPromptBlock");
  scanStalePrompt(ownerBaseline, "lib/project-owner-goal-surface.js#management-baseline");
  scanStalePrompt(teamAssignmentPrompt, "lib/engine.js");
  scanImplementationNoise(teamAssignmentPrompt, "lib/engine.js", "常驻团队交办 prompt");
  for (const entry of toolDescriptionEntries) {
    for (const rule of noiseRules) {
      if (rule.re.test(entry.text)) add("P1", rule.code, entry.file, 1, `${rule.message}（工具 description）`);
    }
    scanStalePrompt(entry.text, entry.file);
  }
  for (const entry of teamReportToolEntries) {
    scanImplementationNoise(entry.text, entry.file, "常驻团队汇报工具 description");
    scanStalePrompt(entry.text, entry.file);
    for (const rule of FORBIDDEN_TERMS) {
      if (rule.re.test(entry.text)) add("P1", rule.code, entry.file, 1, `${rule.message}（常驻团队汇报工具 description）`);
    }
    for (const rule of SKILL_FORBIDDEN_TERMS) {
      if (rule.re.test(entry.text)) add("P1", rule.code, entry.file, 1, `${rule.message}（常驻团队汇报工具 description）`);
    }
  }

  // ---- 现行正文术语/事实扫描 ----
  scanForbidden(skill.split("\n"), "skill/agent-cluster/SKILL.md", add, "P1");
  scanSkillForbidden(skill.split("\n"), "skill/agent-cluster/SKILL.md", add, "P1");
  for (const [id, rendered] of Object.entries(renderedManuals)) {
    scanForbidden(rendered.split("\n"), `skill/manuals/${id}.md`, add, "P1");
    scanCarrierVocabulary(rendered.split("\n"), `skill/manuals/${id}.md`, add, "P1");
  }
  scanForbidden(valuesCoreBlock.split("\n"), "lib/values-core.js", add, "P1");
  scanForbidden(customValuesBlock.split("\n"), "lib/values-core.js", add, "P1");
  for (const [role, block] of Object.entries(roleValuesBlocks)) {
    scanForbidden(block.split("\n"), `lib/values-core.js#valuesRoleBlock(${role})`, add, "P1");
  }
  scanForbidden(standingRulesText.split("\n"), "lib/standing-rules.js", add, "P1");
  scanCarrierVocabulary(standingRulesText.split("\n"), "lib/standing-rules.js", add, "P1");
  scanForbidden(standingRulesPrompt.split("\n"), "lib/standing-rules.js#standingRulesPromptBlock", add, "P1");
  scanForbidden(ownerBaseline.split("\n"), "lib/project-owner-goal-surface.js#management-baseline", add, "P1");
  if (ownerBaseline && !ownerBaseline.includes("生产/不可逆变更任务书写清风险、回滚/止损、负责人、ETA/恢复条件")) {
    add("P1", "SEMANTIC_OWNER_BASELINE_CHANGE_SAFETY", "lib/project-owner-goal-surface.js#management-baseline", 1, "项目负责人管理基线须写明生产/不可逆变更任务书的风险、回滚/止损、负责人、ETA/恢复条件");
  }
  if (ownerBaseline && (!ownerBaseline.includes("提问不停止其他工作")
    || !ownerBaseline.includes("只挂起依赖该决定的分支")
    || !ownerBaseline.includes("不轮询等回复"))) {
    add("P1", "SEMANTIC_OWNER_BASELINE_NONBLOCKING_WAIT", "lib/project-owner-goal-surface.js#management-baseline", 1, "项目负责人管理基线须写明可问但提问不停止其他工作、只挂起依赖该决定的分支、其余继续、不轮询等待");
  }
  if (ownerBaseline && (!ownerBaseline.includes("问与答都不等于签字")
    || !ownerBaseline.includes("用户本轮明示")
    || !ownerBaseline.includes("project_final"))) {
    add("P1", "SEMANTIC_OWNER_BASELINE_SIGNATURE", "lib/project-owner-goal-surface.js#management-baseline", 1, "项目负责人管理基线须写明问答不等于签字，不可逆/越权/对外承诺与 high_risk/project_final 仍须用户本轮明示");
  }
  for (const entry of toolDescriptionEntries) {
    for (const rule of FORBIDDEN_TERMS) {
      if (rule.re.test(entry.text)) add("P1", rule.code, entry.file, 1, rule.message);
    }
  }
  // 公开工具面就是默认可见内容：与新 SKILL 同一套旧编排/旧审批/旧角色教学禁词。
  for (const entry of publicToolEntries) {
    for (const rule of SKILL_FORBIDDEN_TERMS) {
      if (rule.re.test(entry.text)) add("P1", rule.code, entry.file, 1, `${rule.message}（公开工具 description）`);
    }
    for (const rule of FORBIDDEN_TERMS) {
      if (rule.re.test(entry.text)) add("P1", rule.code, entry.file, 1, `${rule.message}（公开工具 description）`);
    }
    scanStalePrompt(entry.text, entry.file);
  }
  // 非默认旧长手册参考必须只剩归档说明；旧课程/旧工具词汇回灌即阻断。
  scanSkillForbidden(reference.split("\n"), "skill/agent-cluster/reference/full-manual.md", add, "P1");
  scanForbidden(reference.split("\n"), "skill/agent-cluster/reference/full-manual.md", add, "P1");
  const referenceFiles = input.referenceFiles && typeof input.referenceFiles === "object" ? input.referenceFiles : {};
  for (const [name, text] of Object.entries(referenceFiles)) {
    if (name === "full-manual.md" || typeof text !== "string") continue;
    scanSkillForbidden(text.split("\n"), `skill/agent-cluster/reference/${name}`, add, "P1");
    scanForbidden(text.split("\n"), `skill/agent-cluster/reference/${name}`, add, "P1");
  }
  // 提示词/技能编写与盲测已拆到 prompt-craft skill；agent-cluster 只保留指针，避免双权威。
  const movedReferenceNames = ["project-skill-authoring.md", "prompt-hygiene-and-bench.md", "skill-steward.md"];
  if (!promptCraftSkill.trim()) {
    add("P1", "COVERAGE_PROMPT_CRAFT_SKILL_MISSING", "skill/prompt-craft/SKILL.md", 1, "未提供 prompt-craft SKILL.md，无法核对拆分后的提示词/技能编写入口");
  } else {
    scanPromptNoise(promptCraftSkill, "skill/prompt-craft/SKILL.md");
    scanSkillForbidden(promptCraftSkill.split("\n"), "skill/prompt-craft/SKILL.md", add, "P1");
    scanForbidden(promptCraftSkill.split("\n"), "skill/prompt-craft/SKILL.md", add, "P1");
    for (const name of movedReferenceNames) {
      if (!promptCraftSkill.includes(name)) {
        add("P1", "SEMANTIC_PROMPT_CRAFT_REFERENCE", "skill/prompt-craft/SKILL.md", 1, `prompt-craft SKILL 缺少按需 reference 指针：${name}`);
      }
    }
  }
  if (Object.keys(promptCraftReferences).length === 0) {
    add("P1", "COVERAGE_PROMPT_CRAFT_REFERENCES_MISSING", "skill/prompt-craft/reference/", 1, "未提供 prompt-craft reference 文件，无法确认拆分后的详版参考仍在");
  }
  for (const [name, text] of Object.entries(promptCraftReferences)) {
    if (typeof text !== "string") continue;
    const file = `skill/prompt-craft/reference/${name}`;
    scanSkillForbidden(text.split("\n"), file, add, "P1");
    scanForbidden(text.split("\n"), file, add, "P1");
  }
  for (const name of movedReferenceNames) {
    if (!Object.hasOwn(promptCraftReferences, name) || !String(promptCraftReferences[name] ?? "").trim()) {
      add("P1", "SEMANTIC_PROMPT_CRAFT_REFERENCE_MISSING", `skill/prompt-craft/reference/${name}`, 1, `prompt-craft 缺少按需参考 ${name}`);
    }
    if (Object.hasOwn(referenceFiles, name)) {
      add("P1", "AGENT_CLUSTER_MOVED_REFERENCE", `skill/agent-cluster/reference/${name}`, 1, `${name} 已移入 prompt-craft skill，不得在 agent-cluster 保留第二份`);
    }
  }
  if (promptCraftSkill.trim() && !String(promptCraftReferences["prompt-hygiene-and-bench.md"] ?? "").includes("## 6. 盲测方法（共享）")) {
    add("P1", "SEMANTIC_PROMPT_CRAFT_SHARED_BENCH", "skill/prompt-craft/reference/prompt-hygiene-and-bench.md", 1, "prompt-hygiene-and-bench.md 须保留共享的 `## 6. 盲测方法` 章节");
  }
  if (!/\bprompt-craft\b/.test(skill)) {
    add("P1", "SEMANTIC_AGENT_CLUSTER_PROMPT_CRAFT_POINTER", "skill/agent-cluster/SKILL.md", 1, "agent-cluster SKILL 须指向 prompt-craft skill（提示词/技能编写与盲测）");
  }
  for (const name of movedReferenceNames) {
    if (skill.includes(name)) {
      add("P1", "AGENT_CLUSTER_MOVED_REFERENCE", "skill/agent-cluster/SKILL.md", 1, `agent-cluster SKILL 不得再列出已移出的 reference：${name}`);
    }
    if (reference.includes(name)) {
      add("P1", "AGENT_CLUSTER_MOVED_REFERENCE", "skill/agent-cluster/reference/full-manual.md", 1, `agent-cluster 索引不得再列出已移出的 reference：${name}`);
    }
  }
  // README 只扫现行基线行（`文档基线` 所在行；其他历史段落不改写）
  const baselineIdx = readmeLines.findIndex((l) => l.includes("文档基线"));
  if (baselineIdx >= 0) scanForbidden([readmeLines[baselineIdx]], "README.md", add, "P1");

  // ---- renderManual() 渲染头：不得回显内部 manual id / 版本（vN 已由噪声规则抓） ----
  const manualIdTokens = [...new Set([...REQUIRED_MANUALS, ...MANUAL_ROLES, ...Object.keys(manuals)])].filter(Boolean);
  const manualIdPattern = new RegExp(
    `(?:^|[^A-Za-z0-9_-])(?:${manualIdTokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?:$|[^A-Za-z0-9_-])`,
    "i",
  );
  for (const [id, rendered] of Object.entries(renderedManuals)) {
    const firstLine = rendered.split("\n", 1)[0] || "";
    const header = /^##\s*角色手册(?:\s*[（(]([^）)\n]*)[）)])?/.exec(firstLine);
    if (!header) {
      add("P1", "MANUAL_RENDER_HEADER_MISSING", `skill/manuals/${id}.md`, 1, "renderManual() 渲染头缺失（应保留 `## 角色手册`）");
      continue;
    }
    const label = header[1] || "";
    if (manualIdPattern.test(label)) {
      add("P1", "MANUAL_RENDER_HEADER_INTERNAL_ID", `skill/manuals/${id}.md`, 1, `renderManual() 渲染头回显了内部 manual id（${label}）；渲染头只写人类可读标题`);
    }
  }

  // ---- 面板可见文案：价值观保存边界/toolbar/来源标签 + panel↔client 同步 ----
  // 只看 values/常驻红线源码区域提取出的字符串字面量；注释与普通代码不会成为 finding。
  const compactCopy = (value) => String(value ?? "").replace(/\s+/g, "");
  const panelCopy = extractPanelVisibleCopy(panel);
  const clientCopy = extractPanelVisibleCopy(client);
  for (const surface of [
    { file: "web/panel.js", source: panel, copy: panelCopy },
    { file: "lib/client.js", source: client, copy: clientCopy },
  ]) {
    if (!surface.source) {
      add("P1", "COVERAGE_PANEL_SOURCE_MISSING", surface.file, 1, "未提供面板源码，价值观可见文案覆盖为空");
      continue;
    }
    if (surface.copy.missing.length > 0) {
      add("P1", "COVERAGE_PANEL_REGION_MISSING", surface.file, 1, `未找到价值观/常驻红线源码区域：${surface.copy.missing.join("、")}；覆盖不得静默跳过`);
      continue;
    }
    for (const entry of surface.copy.entries) {
      if (/子代理提示词|原生成员由\s*lead\s*转达/.test(entry.text)) {
        add("P1", "PANEL_VALUES_WRONG_SCOPE", surface.file, entry.line, "价值观页保存范围只写之后新组装的节点/受管 lead 提示词、在岗项目负责人与常驻 Leader/成员的后续价值观上下文；不得写「子代理提示词」或「原生成员由 lead 转达」");
      }
      for (const rule of noiseRules) {
        if (rule.re.test(entry.text)) add("P1", rule.code, surface.file, entry.line, `${rule.message}（面板可见文案）`);
      }
      for (const rule of FORBIDDEN_TERMS) {
        if (rule.re.test(entry.text)) add("P1", rule.code, surface.file, entry.line, rule.message);
      }
    }
    const visible = surface.copy.entries.map((entry) => compactCopy(entry.text));
    for (const anchor of PANEL_VALUES_REQUIRED_COPIES) {
      if (!visible.some((text) => text.includes(compactCopy(anchor)))) {
        const isScope = anchor === PANEL_VALUES_SCOPE_COPY;
        add(
          "P1",
          isScope ? "PANEL_VALUES_SCOPE_MISSING" : "PANEL_VALUES_REQUIRED_COPY_MISSING",
          surface.file,
          1,
          `价值观页可见文案缺少${isScope ? "保存范围新口径" : "必备文案"}：${anchor}`,
        );
      }
    }
  }
  if (!panelCopy.missing.length && !clientCopy.missing.length && panel && client) {
    const panelSet = new Set(panelCopy.entries.map((entry) => entry.text));
    const clientSet = new Set(clientCopy.entries.map((entry) => entry.text));
    const onlyPanel = [...panelSet].filter((text) => !clientSet.has(text));
    const onlyClient = [...clientSet].filter((text) => !panelSet.has(text));
    if (onlyPanel.length > 0 || onlyClient.length > 0) {
      const sample = (onlyPanel[0] || onlyClient[0] || "").slice(0, 80);
      add(
        "P1",
        "PANEL_VALUES_CLIENT_DRIFT",
        "lib/client.js",
        1,
        `panel/client 的价值观与常驻红线可见字符串不同步（重建 client 后复验）：仅 panel ${onlyPanel.length} 条、仅 client ${onlyClient.length} 条；例：${sample}`,
      );
    }
  }
  // 价值观页红线编辑区（去掉注释与 setAttribute 的 data-* 属性后）不得引用 STANDING_RULE 的内部元数据。
  for (const surface of [
    { file: "web/panel.js", source: panel },
    { file: "lib/client.js", source: client },
  ]) {
    const start = surface.source.indexOf("function defaultStandingRuleItems()");
    const end = start >= 0 ? surface.source.indexOf("function renderValuesPage()", start) : -1;
    if (start < 0 || end < 0) continue;
    const visibleCode = stripSetAttributeCalls(stripJsComments(surface.source.slice(start, end)));
    if (/\bSTANDING_RULE\s*\.\s*(?:id|version)\b/.test(visibleCode)) {
      add(
        "P1",
        "PANEL_STANDING_RULE_METADATA",
        surface.file,
        lineAt(surface.source, start),
        "常驻红线编辑区不得在可见文案拼接 STANDING_RULE.id / .version（内部元数据留数据对象即可）",
      );
    }
  }

  // ---- 关键语义（SKILL 现行正文）----
  const plain = skill.replace(/\*\*/g, "");
  const semantics = [
    { code: "SEMANTIC_SINGLE_TASK_ENTRY", re: /唯一入口：`cluster_task`/, message: "SKILL 现行正文须把 cluster_task 写成唯一默认入口" },
    { code: "SEMANTIC_TASK_THREE_INPUTS", re: /`goal`[\s\S]{0,80}?`doneWhen`[\s\S]{0,80}?`boundary`/, message: "SKILL 现行正文缺交办三件：goal / doneWhen / boundary" },
    { code: "SEMANTIC_TASK_ACTIONS", re: /`action` 为 `plan`[^\n]*`start`[^\n]*`list`[^\n]*`view`[^\n]*`report`[^\n]*`stop`[^\n]*Leader 另有 `next`、`complete`/, message: "SKILL 现行正文缺 cluster_task 的项目负责人动作 plan/start/list/view/report/stop 与 Leader 的 next/complete" },
    { code: "SEMANTIC_TEAM_ACTIONS", re: /`cluster_team`[^\n]*`hire`[^\n]*`list`[^\n]*`resize`[^\n]*`fire`/, message: "SKILL 现行正文缺常驻团队 cluster_team 的 hire/list/resize/fire 入口（仅项目负责人可用）" },
    { code: "SEMANTIC_CONFIG_SINGLE", re: /`single`\s*单件/, message: "SKILL 现行正文缺 single 单件构型" },
    { code: "SEMANTIC_MODE_AUTO", re: /`auto`（默认）/, message: "SKILL 现行正文缺 auto（默认）管理方式" },
    { code: "SEMANTIC_WORKFLOW_FIELDS", re: /带 `schedule` 是 `watch` 值守，带 `gates` 才等真人关口（`gated`）/, message: "SKILL 现行正文须写明 schedule 推出 watch 值守、gates 才等真人关口" },
    { code: "SEMANTIC_QUEUE_CLAIM", re: /`items`[^\n]{0,20}工作池[^\n]{0,80}`next`[^\n]{0,40}`claimId`[^\n]{0,120}`complete`[^\n]{0,80}`delivered\|blocked\|released`/, message: "SKILL 现行正文缺 items 工作池、next 原子领取 claimId 与 complete 交回" },
    { code: "SEMANTIC_DELIVERED_NOT_ACCEPTED", re: /`delivered` 只是待独立复核，不等于 accepted/, message: "SKILL 现行正文须写明 delivered 只是待独立复核而非 accepted" },
    { code: "SEMANTIC_PLAN_START", re: /`plan → start\(planId\)`[^\n]*`plan`[^\n]{0,8}交给?(?:项目内)?规划团队，复核后启用/, message: "SKILL 现行正文缺复杂工作 plan → 复核 → start(planId) 入口" },
    { code: "SEMANTIC_METRIC_REPORT", re: /项目指标用 `report\(metric\)` 提交[\s\S]{0,240}?仅当前工作区在岗 primary(?: 项目负责人)?\s*可写/, message: "SKILL 现行正文缺 report(metric) 项目指标提交入口与仅当前工作区在岗 primary 项目负责人可写" },
    { code: "SEMANTIC_PROJECT_CARD_FIRST_REPORT", re: /项目卡 `northStars\/funnel`[^\n]{0,30}上岗\/接手或目标\/范围\/阶段变化时[^\n]{0,16}`report` 写[\s\S]{0,20}?不猜不编造[\s\S]{0,40}?无种子首报创建[\s\S]{0,40}?未提供字段保留[\s\S]{0,40}?回执核对当前值[\s\S]{0,60}?仅当前工作区在岗 primary(?: 项目负责人)?\s*可写/, message: "SKILL 现行正文缺可执行的项目卡规则：上岗/接手或变化时用 report 定义或更新、不猜不编造、无种子首报创建、未提供字段保留、回执核对当前值、仅当前工作区在岗 primary 可写" },
    { code: "SEMANTIC_EXECUTION_ENTITIES", re: /执行实体只有\s*`session`\s*和\s*`subagent`/, message: "SKILL 现行正文缺执行实体只有 session 和 subagent" },
    { code: "SEMANTIC_OWNER_IS_ROLE", re: /owner 是角色，不是某个 session/, message: "SKILL 现行正文须写明 owner 是角色不是某个 session/attempt" },
    { code: "SEMANTIC_ATTEMPT_CONTINUES_SAME_TASK", re: /(?:换 attempt 或会话|新 attempt\/session)[^\n]{0,10}接续同一(?:个)? task id/, message: "SKILL 现行正文缺「换 attempt/会话接续同一个 task id」" },
    { code: "SEMANTIC_SELF_SERVICE_BY_DELIVERY", re: /需独立交付\/复核或生产\/不可逆变更就拆解派工/, message: "SKILL 现行正文缺「需独立交付/复核或生产/不可逆变更才拆解派工」的执行边界" },
    { code: "SEMANTIC_INDEPENDENT_VERIFY_DEFAULT", re: /独立复核由插件自动产生|插件自动安排[^\n]{0,30}独立 verifier/, message: "SKILL 现行正文缺独立复核由插件自动产生（不可跳过/改成自验）" },
    { code: "SEMANTIC_VERIFIER_DISTINCT_ENTITY", re: /生产者与独立 verifier 必须是不同的执行实体/, message: "SKILL 现行正文须写明生产者与独立 verifier 是不同执行实体" },
    { code: "SEMANTIC_NO_ACCEPTANCE_WITHOUT_EVIDENCE", re: /没有独立复核回执与可回读证据，不得称已验收或已交付/, message: "SKILL 现行正文缺「没有独立复核回执与可回读证据，不得称已验收或已交付」" },
    { code: "SEMANTIC_EVIDENCE_FIRST", re: /证据先行[^\n]*可回查证据指针/, message: "SKILL 现行正文缺证据先行与可回查证据指针" },
    { code: "SEMANTIC_UNVERIFIED_LABEL", re: /未验证只能标「未验证」[^\n]*不算通过/, message: "SKILL 现行正文缺未验证的诚实标签「未验证，不算通过」" },
    { code: "SEMANTIC_READONLY_DEFAULT", re: /默认只读[^\n]{0,60}(?:`writeScope`|只读边界)/, message: "SKILL 现行正文缺只读默认与 writeScope 边界（不得把常驻成员一律说成只读）" },
    { code: "SEMANTIC_EXPLICIT_WRITE_SCOPE", re: /`writeScope`[^\n]*(?:未给就不能写|不能写|显式给|只读)/, message: "SKILL 现行正文缺写必须显式给 writeScope" },
    { code: "SEMANTIC_HUMAN_ONLY_SIGNING", re: /真人授权、禁自签[^\n]*agent 不代签、不自签/, message: "SKILL 现行正文缺真人授权、agent 不代签不自签" },
    { code: "SEMANTIC_SILENCE_NOT_CONSENT", re: /沉默、未回应不等于同意/, message: "SKILL 现行正文缺「沉默/未回应不等于同意」" },
    { code: "SEMANTIC_STOP_REASONS", re: /仅在这些理由停手[^\n]*doneWhen[^\n]*真人明确叫停[^\n]*硬墙或时限到/, message: "SKILL 现行正文缺停止理由（doneWhen 达成/真人叫停/不可逆红线/硬墙时限）" },
    { code: "SEMANTIC_STOP_HANDOFF", re: /停手写清断点[^\n]*残留[^\n]*下一动作[^\n]*负责人[^\n]*恢复条件/, message: "SKILL 现行正文缺停手断点四件：残留/下一动作/负责人/恢复条件" },
    { code: "SEMANTIC_HARD_STOP_NO_DISPATCH", re: /硬墙或显式\s*`?stop`?\s*后不再派发/, message: "SKILL 现行正文缺「硬墙或显式 stop 后不再派发」" },
    { code: "SEMANTIC_WAIT_NONBLOCKING", re: /可问；只挂依赖分支，其余继续，不轮询/, message: "SKILL 现行正文缺「可问但只挂依赖分支、其余继续、不轮询」的等待边界" },
    { code: "SEMANTIC_SKILL_SIGNATURE", re: /问答与沉默不等于签字；high_risk\/project_final\/不可逆仍须用户本轮明示/, message: "SKILL 停止段须写明问答/沉默不等于签字，high_risk/project_final/不可逆仍须用户本轮明示" },
    { code: "SEMANTIC_VIEW_LIST_ALL_NONTERMINAL", re: /`list`[^\n]{0,80}(?:未终态|未终态任务)[^\n]{0,120}completed\/cancelled[^\n]{0,120}`status`[^\n]{0,20}过滤/, message: "SKILL 现行正文缺 list 覆盖本工作区所有未终态任务（含 blocked）且支持 status 过滤" },
    { code: "SEMANTIC_RECEIPT_FIELDS", re: /`start` 回执[^\n]*任务标识[^\n]*owner[^\n]*`nextAction`/, message: "SKILL 现行正文缺 start 回执的实有字段（任务标识、owner、nextAction）" },
    { code: "SEMANTIC_ERROR_FIELDS", re: /报错[^\n]*`code`[^\n]*(?:`field=…`|field=)[^\n]*下一步/, message: "SKILL 现行正文缺报错读法：回执 code + 文本 field=…（有值时）+「下一步」指令；不得写 nextAction.text/error.code" },
    { code: "SEMANTIC_OWNER_NATIVE_SUBAGENT", re: /原生 `subagent`（默认工作区可写、只带干活工具/, message: "SKILL 现行正文须写明原生 subagent 默认工作区可写并只带干活工具（不带治理/管理件）" },
    { code: "SEMANTIC_OWNER_SESSION_SEND", re: /`session_send`（配 `session_list`[^）]*）/, message: "SKILL 现行正文须写明负责人与普通会话/已知 sessionId 会话沟通用 session_send（配 session_list）" },
    { code: "SEMANTIC_OWNER_PEER_PRIORITY", re: /优先 `cluster_peer_send`（`cluster_peers` 查目录）/, message: "SKILL 现行正文须写明发给集群治理 active peer 或其他工作区负责人优先 cluster_peer_send" },
    { code: "SEMANTIC_VALUES_ROLE_CONTEXT", re: /价值观[^\n]*(?:按角色|自动)[^\n]*注入[^\n]*不手抄价值观/, message: "SKILL 现行正文须写明价值观短句由插件按角色自动注入、派工不手抄（不得写 prompt.context）" },
    { code: "SEMANTIC_LEADER_LIMITS", re: /常驻 Leader[^\n]*只能 `cluster_task`[^\n]*list\/view\/next\/complete\/report\/stop[^\n]*不能 `start`/, message: "SKILL 现行正文须写明常驻 Leader 的本人 claim 动作及不能 start/管理团队" },
    { code: "SEMANTIC_TEAM_ONLY_OWNER", re: /`cluster_team` 只有项目负责人可用/, message: "SKILL 现行正文须写明 cluster_team 仅项目负责人可用" },
    { code: "SEMANTIC_AUTO_VERIFICATION", re: /交付后插件自动安排不同执行实体的独立 verifier 对原始证据复核，通过记 `?verified`? 并解锁下游/, message: "SKILL 现行正文缺交付后插件自动安排独立 verifier、通过记 verified 并解锁下游" },
    { code: "SEMANTIC_VERIFIED_ACCEPTED_SEPARATION", re: /通过记 `?verified`? 并解锁下游[\s\S]{0,80}`?accepted`? 只留项目\/阶段最终或明确真人关口/, message: "SKILL 现行正文须区分交付自动复核的 verified 与只留项目/阶段最终或真人关口的 accepted" },
    { code: "SEMANTIC_NO_MANUAL_VERIFY_ACTION", re: /独立复核由插件自动产生，(?:不存在|没有)手工 `verify` action/, message: "SKILL 现行正文须写明独立复核由插件自动产生，不存在手工 verify action" },
    { code: "SEMANTIC_TEAM_HARD_LIMITS", re: /(?=[\s\S]*团队默认最多 5 支（项目可调，retired 不占）)(?=[\s\S]*`maxWorkers`[^\n]{0,8}1\.\.64[（(\s]*结构上限，非并行配额)(?=[\s\S]*新增越限拒绝)/, message: "SKILL 须写明当前限额口径：active/draining 团队默认 5 支且项目可调、maxWorkers 1..64 是结构上限而非并行配额，新增越限拒绝" },
  ];
  for (const rule of semantics) {
    if (!rule.re.test(plain)) add("P0", rule.code, skillFile, 1, rule.message);
  }
  // lead 手册正确口径：工作纪律非自动催办 + 自动独立复核与自验的边界
  const leadText = String(manuals.lead ?? "");
  const leadFile = "skill/manuals/lead.md";
  if (!/行为纪律[^。\n]{0,40}?必须遵守[^。\n]{0,30}?(?:非|不是)[^。\n]{0,20}硬闸门/.test(leadText)) {
    add("P0", "SEMANTIC_LEAD_DISCIPLINE", leadFile, 1, "lead 手册缺正确纪律口径（须为「行为纪律（必须遵守；非工具自动硬闸门）」）");
  }
  if (!/不会自动催办|只对验收\/交付闸门硬拒绝/.test(leadText)) {
    add("P0", "SEMANTIC_LEAD_NON_AUTO", leadFile, 1, "lead 手册须明确插件只对验收/交付硬拒绝、不会自动催办");
  }
  if (!/delivered 只待独立复核，不是 accepted/.test(leadText)) {
    add("P0", "SEMANTIC_LEAD_DELIVERED_NOT_ACCEPTED", leadFile, 1, "lead 手册须写明 delivered 只是待独立复核，不是 accepted");
  }
  if (!/没有独立复核回执与可回读证据，不得称已验收或已交付/.test(leadText)) {
    add("P0", "SEMANTIC_LEAD_NO_ACCEPTANCE_WITHOUT_EVIDENCE", leadFile, 1, "lead 手册缺「没有独立复核回执与可回读证据，不得称已验收或已交付」");
  }
  if (!/操作本人活动 claim/.test(leadText) || !/不能 `start`、不能 `plan`、不能管理团队/.test(leadText)) {
    add("P0", "SEMANTIC_LEAD_CLAIM_AND_BOUNDS", leadFile, 1, "lead 手册须写明只能操作本人 claim，不能 start/plan/管理团队");
  }
  if (!/`send_message`[^\n]*本队成员/.test(leadText)) {
    add("P0", "SEMANTIC_LEAD_TEAM_COMM", leadFile, 1, "lead 手册须写明可用 send_message 给本队成员催办纠偏");
  }
  if (!/成员最终回复自动回传/.test(leadText)) {
    add("P0", "SEMANTIC_LEAD_FINAL_RETURN", leadFile, 1, "lead 手册须写明成员最终回复自动回传给 Leader");
  }
  if (!/`kind=completed`[^\n]*至少一条非空 evidence/.test(leadText)) {
    add("P0", "SEMANTIC_LEAD_COMPLETED_EVIDENCE", leadFile, 1, "lead 手册须写明 kind=completed 报告至少带一条非空 evidence");
  }
  if (!/最多补催 2 次/.test(leadText) || !/final_report_missing/.test(leadText)) {
    add("P0", "SEMANTIC_LEAD_REMINDER_CAP", leadFile, 1, "lead 手册须写明最多 2 次有界补催、仍缺报告按 failed/final_report_missing 收口");
  }
  if (!/价值观[^\n]*prompt\.context/.test(leadText) || !/不转抄价值观/.test(leadText)) {
    add("P0", "SEMANTIC_LEAD_VALUES_CONTEXT", leadFile, 1, "lead 手册须写明价值观由插件经 prompt.context 注入，派工 prompt 不转抄价值观");
  }
  const supervisorText = String(manuals.supervisor ?? "");
  const supervisorFile = "skill/manuals/supervisor.md";
  const executorText = String(manuals.executor ?? "");
  if (!/独立监督手册/.test(supervisorText) || !/只读/.test(supervisorText) || !/不生产/.test(supervisorText) || !/不验收/.test(supervisorText)) {
    add("P0", "SEMANTIC_SUPERVISOR_READONLY", supervisorFile, 1, "supervisor 手册须说明独立只读、不生产、不验收、不代签");
  }
  // 角色手册与实际 NodeSurface 权限必须同向：Leader 的放行工具由导出常量核对；
  // 未开通入口只能如实写缺口，不能教角色直接调用。
  const leadAllowed = Array.isArray(input.leadAllowedTools) ? input.leadAllowedTools : [];
  const nodeDenied = Array.isArray(input.nodeDeniedTools) ? input.nodeDeniedTools : [];
  if (leadAllowed.length === 0 || nodeDenied.length === 0) {
    add("P1", "COVERAGE_ROLE_SURFACES_MISSING", "lib/node-surface.js", 1, "未提供 LEAD_ALLOWED_TOOLS / NODE_DENIED_TOOLS，无法核对角色提示词与实际工具面");
  } else {
    if (!sameOrder(leadAllowed, ["subagent", "send_message", "list_agents", "cluster_task", "cluster_peers", "cluster_peer_send"])) {
      add("P1", "ROLE_LEAD_TOOL_SURFACE_DRIFT", "lib/node-surface.js", 1, `常驻 Leader 放行面应与角色手册一致：subagent/send_message/list_agents/cluster_task/cluster_peers/cluster_peer_send；实际 ${leadAllowed.join("/")}`);
    }
    if (leadAllowed.includes("cluster_team")) add("P1", "ROLE_LEAD_TEAM_FORBIDDEN", "lib/node-surface.js", 1, "常驻 Leader 不得被放行 cluster_team");
    for (const tool of ["cluster_task", "cluster_team", "cluster_peers", "cluster_peer_send", "subagent", "subagent_fork", "workflow", "schedule_create", "send_message", "list_agents"]) {
      if (!nodeDenied.includes(tool)) add("P1", "ROLE_WORKER_SURFACE_DRIFT", "lib/node-surface.js", 1, `普通执行节点未裁剪 ${tool}，与 executor 手册「无管理工具」不一致`);
    }
    if (!/可用 `cluster_task` 的 `list`、`view`、`next`、`complete`、`report`、`stop`/.test(leadText)) {
      add("P0", "SEMANTIC_LEAD_ALLOWED_ACTIONS", leadFile, 1, "lead 手册的 cluster_task 动作须与真实放行一致：list/view/next/complete/report/stop");
    }
    if (!/原生 `subagent`/.test(leadText) || !/不能 `start`、不能 `plan`、不能管理团队/.test(leadText)) {
      add("P0", "SEMANTIC_LEAD_DENIED_ACTIONS", leadFile, 1, "lead 手册须写明可用原生 subagent，但不能 start/plan/管理团队");
    }
    if (!/不调(?:用)?治理\/团队工具/.test(executorText)) {
      add("P0", "SEMANTIC_EXECUTOR_NO_GOVERNANCE", "skill/manuals/executor.md", 1, "executor 手册须写明不调用治理工具");
    }
  }
  const roleFaces = [
    ["verifier", /只读核对[\s\S]*最终回复必须且只能包含一个 `json` 代码块[\s\S]*`pass`[\s\S]*`evidence`[\s\S]*`checks`/],
    ["integrator", /reduce 可用 `cluster_task` 的 `list`、`view`、`report`/],
    ["cell-leader", /reduce 可用 `cluster_task` 的 `list`、`view`、`report`/],
    ["auditor", /auditor 可用 `cluster_task` 的 `list`、`view`、`report` 只读账本与证据/],
    ["supervisor", /supervisor 可用 `cluster_task` 的 `list`、`view`、`report` 只读工作与证据并提交异常汇报；可用 `cluster_peer_send`/],
  ];
  for (const [id, re] of roleFaces) {
    if (!re.test(String(manuals[id] ?? ""))) {
      add("P0", "SEMANTIC_ROLE_SURFACE_HONESTY", `skill/manuals/${id}.md`, 1, `${id} 手册须与 ROLE_RULES 的实际可见工具面一致，不能教调用不存在的权限`);
    }
  }
  const roleStaleClaims = [
    ["verifier", /尚未向 verifier 开放 view\/report/],
    ["integrator", /当前 reduce 不直接调用 `cluster_task`/],
    ["cell-leader", /当前不(?:生成|产生)该角色|SmallCell/],
    ["auditor", /当前 auditor 不能直接调用 `cluster_task`/],
    ["supervisor", /同样未向 supervisor 开通/],
  ];
  for (const [id, re] of roleStaleClaims) {
    if (re.test(String(manuals[id] ?? ""))) {
      add("P0", "SEMANTIC_ROLE_STALE_UNAVAILABLE", `skill/manuals/${id}.md`, 1, `${id} 手册仍把已按 ROLE_RULES 开放的入口写成未开通`);
    }
  }
  if (/可用 `cluster_task`|用 `report` 提交复核|禁用\s*`?\{type,\s*ref,\s*note\}/.test(String(manuals.verifier ?? ""))) {
    add("P0", "SEMANTIC_VERIFIER_NO_GOVERNANCE", "skill/manuals/verifier.md", 1, "verifier 只读核对，不调用 cluster_task/report；结论由最终回复唯一一个 json 代码块（pass/evidence/checks）交付");
  }

  // ---- 六条准则顺序/名称/覆盖一致 ----
  const blockNames = extractBlockNames(valuesCoreBlock);
  if (!sameOrder(blockNames, VALUES_CORE_ORDER)) {
    add("P0", "VALUES_CORE_ORDER", "lib/values-core.js", 1, `valuesCoreBlock() 六条名称/顺序不符：期望 ${VALUES_CORE_ORDER.join("、")}；实际 ${blockNames.join("、") || "缺失"}`);
  }
  const valuesText = String(manuals.values ?? "");
  const valuesNames = extractValuesManualNames(valuesText);
  if (!sameOrder(valuesNames, VALUES_CORE_ORDER)) {
    add("P0", "VALUES_MANUAL_ORDER", "skill/manuals/values.md", findIndexLine(valuesText, "一页 6 条卡"), `values 手册六条名称/顺序不符：期望 ${VALUES_CORE_ORDER.join("、")}；实际 ${valuesNames.join("、") || "缺失"}`);
  }
  const roleValuesChars = {};
  for (const role of Object.keys(VALUES_FOR_ROLE)) {
    const block = roleValuesBlocks[role] ?? valuesRoleBlock(role);
    const budget = ROLE_VALUES_BUDGETS[role];
    roleValuesChars[role] = block.length;
    if (typeof budget !== "number" || block.length > budget) {
      add("P2", "BUDGET_VALUES_ROLE_CONTEXT", "lib/values-core.js", 1, `valuesRoleBlock(${role}) ${block.length}/${budget ?? "未配置"} 字符超角色价值观硬预算；角色块不能灌长卡`);
    }
    if (/可观察行为|反例|通用动作/.test(block)) {
      add("P1", "SEMANTIC_VALUES_ROLE_CONTEXT", "lib/values-core.js", 1, `valuesRoleBlock(${role}) 不得渲染 behaviors/反例/通用动作长尾，只下发精选短句`);
    }
  }
  // ---- 角色价值观矩阵 / core 短句 / 常驻红线 prompt 短块 ----
  for (const [role, expectedIds] of Object.entries(VALUES_ROLE_MATRIX)) {
    const ids = Array.isArray(VALUES_FOR_ROLE[role]) ? [...VALUES_FOR_ROLE[role]] : null;
    if (!ids || !sameOrder(ids, [...expectedIds])) {
      add("P0", "VALUES_ROLE_MATRIX", "lib/values-core.js", 1, `VALUES_FOR_ROLE.${role} 应为 ${expectedIds.join("/")}；实际 ${ids ? ids.join("/") : "缺失"}`);
      continue;
    }
    if (!ids.includes("facts") || !ids.includes("integrity")) {
      add("P0", "VALUES_ROLE_UNIVERSAL", "lib/values-core.js", 1, `VALUES_FOR_ROLE.${role} 必须同时包含 facts 与 integrity`);
    }
    const block = roleValuesBlocks[role] ?? valuesRoleBlock(role);
    if (typeof block !== "string" || !block) continue;
    for (const id of ids) {
      const item = VALUES_CORE_ITEMS.find((entry) => entry.id === id);
      if (!item) continue;
      if (!block.includes(`- ${item.name}：${item.core}`)) {
        add("P1", "SEMANTIC_VALUES_ROLE_CORE", "lib/values-core.js", 1, `valuesRoleBlock(${role}) 缺 ${item.name} 的 core 短句「${item.core}」；默认不得改回完整 text`);
      }
      if (item.text !== item.core && block.includes(item.text)) {
        add("P1", "SEMANTIC_VALUES_ROLE_FULL_TEXT", "lib/values-core.js", 1, `valuesRoleBlock(${role}) 不得注入 ${item.name} 的完整 text 长句`);
      }
    }
  }
  if (standingRulesPrompt) {
    if (!standingRulesPrompt.startsWith("【常驻红线 · 最高优先级】")) {
      add("P1", "SEMANTIC_STANDING_RULES_PROMPT_HEAD", "lib/standing-rules.js#standingRulesPromptBlock", 1, "常驻红线 prompt 短块必须以【常驻红线 · 最高优先级】开头");
    }
    if (standingRulesPrompt.split("\n").length !== 2) {
      add("P1", "SEMANTIC_STANDING_RULES_PROMPT_SHAPE", "lib/standing-rules.js#standingRulesPromptBlock", 1, "常驻红线 prompt 短块必须只有标题/原文两行");
    }
    if (/效力：|定位：|不是技术拦截|不可被任何任务约束覆盖/.test(standingRulesPrompt)) {
      add("P1", "SEMANTIC_STANDING_RULES_PROMPT_TAIL", "lib/standing-rules.js#standingRulesPromptBlock", 1, "常驻红线 prompt 短块不得带效力/定位/不是技术拦截等说明长尾（只留面板帮助与文档）");
    }
    if (!standingRulesPrompt.includes(STANDING_RULE_TITLE)) {
      add("P1", "SEMANTIC_STANDING_RULES_PROMPT_TITLE", "lib/standing-rules.js#standingRulesPromptBlock", 1, "常驻红线 prompt 短块缺当前内置标题");
    }
    if (standingRulesPrompt.length > STANDING_RULES_PROMPT_CHARS_LIMIT) {
      add("P2", "BUDGET_STANDING_RULES_PROMPT", "lib/standing-rules.js#standingRulesPromptBlock", 1, `常驻红线 prompt 短块 ${standingRulesPrompt.length}/${STANDING_RULES_PROMPT_CHARS_LIMIT} 字符超硬预算；说明长尾不得回流 prompt`);
    }
  }
  if (standingRulesText && (!standingRulesText.includes(STANDING_RULE_PRECEDENCE) || !standingRulesText.includes("不是技术拦截"))) {
    add("P1", "SEMANTIC_STANDING_RULES_DISPLAY", "lib/standing-rules.js#standingRulesBlock", 1, "完整展示块须保留最高优先级效力与「不是技术拦截」定位（供面板帮助/校验/文档）");
  }

  // ---- 体量硬预算 ----
  const skillBytes = Buffer.byteLength(skill, "utf8");
  if (skillBytes > SKILL_BYTES_LIMIT) {
    add("P2", "BUDGET_SKILL", skillFile, 1, `SKILL ${skillBytes}/${SKILL_BYTES_LIMIT} bytes 超硬预算；${BUDGET_HINT}`);
  }
  const manualSizes = {};
  for (const [id, raw] of Object.entries(manuals)) {
    const bytes = Buffer.byteLength(String(raw ?? ""), "utf8");
    manualSizes[id] = bytes;
    const limit = MANUAL_BYTES_LIMITS[id];
    if (limit && bytes > limit) {
      add("P2", "BUDGET_MANUAL", `skill/manuals/${id}.md`, 1, `${id}.md ${bytes}/${limit} bytes 超硬预算；${BUDGET_HINT}`);
    }
  }
  if (runtimeSourceFiles.length === 0) {
    add("P1", "COVERAGE_RUNTIME_SOURCES_MISSING", "lib/tools.js", 1, "未提供运行时 nextAction/错误文案源文件（tools.js/task-entry.js/work-projection.js/work-queue.js），运行时可见文本覆盖为空");
  }
  const blockChars = valuesCoreBlock.length;
  if (blockChars > VALUES_CORE_CHARS_LIMIT) {
    add("P2", "BUDGET_VALUES_CORE", "lib/values-core.js", 1, `valuesCoreBlock() ${blockChars}/${VALUES_CORE_CHARS_LIMIT} 字符超硬预算；${BUDGET_HINT}`);
  }
  const customBlockChars = customValuesBlock.length;
  if (customBlockChars > VALUES_CORE_CUSTOM_CHARS_LIMIT) {
    add("P2", "BUDGET_VALUES_CORE_CUSTOM", "lib/values-core.js", 1, `valuesCoreBlock(defaultValuesCards()) ${customBlockChars}/${VALUES_CORE_CUSTOM_CHARS_LIMIT} 字符超自定义完整渲染上限；默认 valuesCoreBlock() 仍受 ${VALUES_CORE_CHARS_LIMIT} 约束`);
  }
  const toolCount = toolDefinitions.length + workspaceToolDefinitions.length + peerToolDefinitions.length;
  const toolParamDescriptions = toolDescriptionEntries.filter((entry) => entry.kind === "parameter").length;
  const toolDescriptionChars = toolDescriptionEntries.reduce((sum, entry) => sum + entry.text.length, 0);
  const coverage = {
    tools: {
      count: toolCount,
      clusterTools: toolDefinitions.length,
      workspaceTools: workspaceToolDefinitions.length,
      peerTools: peerToolDefinitions.length,
      parameterDescriptions: toolParamDescriptions,
      descriptionChars: toolDescriptionChars,
      publicTools: publicToolDefinitions.length,
      publicToolDescriptions: publicToolEntries.length,
      publicPeerDescriptionChars,
      ownerTaskSchemaChars,
    },
    referenceBytes: Buffer.byteLength(reference, "utf8"),
    standingRulesChars: standingRulesText.length,
    standingRulesPromptChars: standingRulesPrompt.length,
    ownerBaselineChars: ownerBaseline.length,
    renderedManuals: Object.keys(renderedManuals).length,
    valuesCoreCustomChars: customBlockChars,
    valuesRoleChars: roleValuesChars,
    panelVisibleStrings: panelCopy.entries.length,
    clientVisibleStrings: clientCopy.entries.length,
    runtimeSources: runtimeSourceFiles.length,
  };
  const peerCharReport = Object.entries(publicPeerDescriptionChars)
    .map(([name, chars]) => `${name}=${chars}`)
    .join("、");
  const coverageNote = `覆盖（仅本次自动体检，不含语义审阅）：工具 description ${toolCount} 个内部定义 + ${publicToolDefinitions.length} 个公开工具/${toolParamDescriptions} 个参数/${toolDescriptionChars} 字符；rendered 手册 ${Object.keys(renderedManuals).length} 本；reference ${Buffer.byteLength(reference, "utf8")} bytes（不加载）；standingRulesBlock ${standingRulesText.length} 字符 / prompt 短块 ${standingRulesPrompt.length} 字符；自定义价值观完整渲染 ${customBlockChars} 字符；panel/client 可见文案字面量 ${panelCopy.entries.length}/${clientCopy.entries.length} 条；runtime 运行时文案源文件 ${runtimeSourceFiles.length} 个；公开 peer description 字符 ${peerCharReport}/${PUBLIC_PEER_DESCRIPTION_CHARS_LIMIT}；负责人窄 cluster_task schema ${ownerTaskSchemaChars ?? "未读到"}/${OWNER_TASK_SCHEMA_CHARS_LIMIT} 字符`;

  const versions = { skill: skillVersion, manuals: manualVersions, valuesCore: coreVer ? coreVer[1] : null };
  const sizes = {
    skillBytes,
    manuals: manualSizes,
    valuesCoreChars: blockChars,
    valuesCoreCustomChars: customBlockChars,
    valuesRoleChars: roleValuesChars,
    standingRulesChars: standingRulesText.length,
    standingRulesPromptChars: standingRulesPrompt.length,
    toolCount,
    toolParamDescriptions,
    toolDescriptionChars,
  };
  const manualList = Object.entries(manualVersions)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, v]) => `${id} v${v}`)
    .join(", ");
  const summary = `skill hygiene ok: skill v${skillVersion}, manuals ${manualList}, SKILL ${skillBytes}/${SKILL_BYTES_LIMIT} bytes, baseline ${blockChars}/${VALUES_CORE_CHARS_LIMIT} chars`;
  return { ok: findings.length === 0, findings, versions, sizes, summary, coverage, coverageNote };
}

/** 读取仓库真实文件构造体检输入。root = dsh-plugin 目录。 */
export function loadRepoHygieneInput(pluginRoot) {
  const read = (rel) => readFileSync(join(pluginRoot, rel), "utf8");
  const manualDir = join(pluginRoot, "skill", "manuals");
  const manuals = {};
  for (const name of readdirSync(manualDir).filter((f) => f.endsWith(".md")).sort()) {
    manuals[name.slice(0, -3)] = read(`skill/manuals/${name}`);
  }
  return {
    skill: read("skill/agent-cluster/SKILL.md"),
    reference: read("skill/agent-cluster/reference/full-manual.md"),
    referenceFiles: Object.fromEntries(
      readdirSync(join(pluginRoot, "skill", "agent-cluster", "reference"))
        .filter((f) => f.endsWith(".md")).sort()
        .map((f) => [f, read(`skill/agent-cluster/reference/${f}`)]),
    ),
    promptCraftSkill: read("skill/prompt-craft/SKILL.md"),
    promptCraftReferences: Object.fromEntries(
      readdirSync(join(pluginRoot, "skill", "prompt-craft", "reference"))
        .filter((f) => f.endsWith(".md")).sort()
        .map((f) => [f, read(`skill/prompt-craft/reference/${f}`)]),
    ),
    manuals,
    valuesCore: read("lib/values-core.js"),
    // 以下都是真实函数的现算输出/定义（不是测试或字面量副本）：main 也走同一个 loader。
    valuesCoreBlock: valuesCoreBlock(),
    valuesCoreCustomBlock: valuesCoreBlock(defaultValuesCards()),
    valuesRoleBlocks: Object.fromEntries(
      Object.keys(VALUES_FOR_ROLE).map((role) => [role, valuesRoleBlock(role)]),
    ),
    standingRulesBlock: standingRulesBlock(),
    standingRulesPromptBlock: standingRulesPromptBlock(),
    ownerManagementBaseline: PROJECT_OWNER_MANAGEMENT_BASELINE_TEXT,
    tools: createClusterTools({ engine: {} }),
    publicTools: createPublicTools({ engine: {}, stateDir: null }),
    // 常驻团队汇报工具：只取 description/parameters；传给工具的 engine 永不执行。
    teamReportTools: createTeamReportTools({ engine: {}, stateDir: null }),
    // 真实 Leader 交办 prompt：固定占位团队，不触达任何实例或运行态。
    teamAssignmentPrompt: persistentTeamAssignmentPrompt(
      { name: "技能卫生检查组", charter: "检查提示词", maxWorkers: 1 },
      { goal: "检查交办提示词", doneWhen: "只读检查完成" },
    ),
    leadAllowedTools: LEAD_ALLOWED_TOOLS,
    nodeDeniedTools: NODE_DENIED_TOOLS,
    workspaceTools: createWorkspaceToolDefinitions(),
    // createPeerTools 定义只用 metadata（description/parameters），stub engine/null stateDir 不执行、不写 journal。
    peerTools: createPeerTools({ engine: {}, stateDir: null }),
    runtimeInfo: read("lib/runtime-info.js"),
    readme: read("README.md"),
    rootReadme: read("../README.md"),
    panel: read("web/panel.js"),
    client: read("lib/client.js"),
    runtimeSources: {
      "lib/tools.js": read("lib/tools.js"),
      "lib/task-entry.js": read("lib/task-entry.js"),
      "lib/work-projection.js": read("lib/work-projection.js"),
      "lib/work-queue.js": read("lib/work-queue.js"),
    },
  };
}

async function main() {
  const here = dirname(fileURLToPath(import.meta.url));
  const pluginRoot = resolve(here, "..");
  const input = loadRepoHygieneInput(pluginRoot);
  const result = checkSkillHygiene(input);
  if (result.ok) {
    console.log(result.summary);
    console.error(result.coverageNote);
    return;
  }
  for (const f of result.findings) {
    console.error(`✗ [${f.severity}] ${f.code} ${f.file}:${f.line} ${f.message}`);
  }
  console.error(`skill hygiene 未通过：${result.findings.length} 项（全部阻断）；修复后重跑 \`node scripts/check_skill_hygiene.js\` 与 \`bash scripts/gate.sh --quick\``);
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
