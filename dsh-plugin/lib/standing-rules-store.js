/**
 * standing-rules-store.js — 常驻红线标题/原文的运行期人类覆盖层。
 *
 * 内置默认仍由 standing-rules.js 的常量持有；本模块只把人类在面板保存的
 * 唯一一条规则写到 `<overridesDir>/standing-rules.json`（原子写、0600）。
 * 不写仓库，不改内置 version / id，不改 campaign、历史提示词或账本。
 * 覆盖只影响保存之后重新生成的提示词上下文与工具状态输出；只允许改 title/text，“最高优先级、不可被任何任务约束覆盖”的效力与定位说明仍是固定语义。人类自定义 title/text 只受本文件上限约束；hygiene 的 200 字 prompt 短块预算只约束内置默认输出，不改写/截断用户配置。
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  STANDING_RULES,
  STANDING_RULE_ID,
  standingRulesBlock,
} from "./standing-rules.js";

export const STANDING_RULES_STORE_FILE = "standing-rules.json";
export const STANDING_RULES_STORE_VERSION = 1;
export const STANDING_RULES_LIMITS = Object.freeze({
  title: 80,
  text: 2000,
  block: 4000,
});

export function defaultStandingRuleItems() {
  return STANDING_RULES.map((rule) => ({ id: rule.id, title: rule.title, text: rule.text }));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function textField(value) {
  if (typeof value !== "string") return { ok: false };
  // 单行化：红线标题/原文保持为块中的一行，避免输入空白破坏注入结构。
  const text = value.replace(/\s+/g, " ").trim();
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text)) return { ok: false, control: true };
  return { ok: true, text };
}

function sameDefaultItems(items) {
  try {
    return JSON.stringify(items) === JSON.stringify(defaultStandingRuleItems());
  } catch {
    return false;
  }
}

/**
 * 校验唯一的常驻红线。接受 `{title,text}`、单元素数组或 `{items:[...]}`。
 * 成功返回固定 id 的规范化副本；失败返回面向人的错误，不包含路径/堆栈。
 */
export function normalizeStandingRuleItems(input) {
  let raw = null;
  if (Array.isArray(input)) raw = input;
  else if (isPlainObject(input) && Array.isArray(input.items)) raw = input.items;
  else if (isPlainObject(input) && (Object.prototype.hasOwnProperty.call(input, "title")
    || Object.prototype.hasOwnProperty.call(input, "text"))) raw = [input];
  if (!raw) return { ok: false, errors: ["常驻红线必须是包含 title/text 的对象或单条规则数组"] };
  if (raw.length !== 1) return { ok: false, errors: [`常驻红线必须正好一条（收到 ${raw.length} 条）`] };

  const item = raw[0];
  if (!isPlainObject(item)) return { ok: false, errors: ["常驻红线必须是对象"] };
  // 面板只需提交 title/text；id 省略时归位唯一内置规则，显式错误 id 仍拒绝。
  const id = item.id === undefined || item.id === null || item.id === ""
    ? STANDING_RULE_ID
    : (typeof item.id === "string" ? item.id.trim() : "");
  if (id !== STANDING_RULE_ID) {
    return { ok: false, errors: ["常驻红线 id 不匹配：只能编辑内置的唯一规则，不能新增、删除或改名 id"] };
  }
  const title = textField(item.title);
  const text = textField(item.text);
  const errors = [];
  if (!title.ok || !title.text) {
    errors.push(`红线标题${title.control ? "含无效控制字符" : "必须是非空文本"}`);
  } else if (title.text.length > STANDING_RULES_LIMITS.title) {
    errors.push(`红线标题最多 ${STANDING_RULES_LIMITS.title} 字`);
  }
  if (!text.ok || !text.text) {
    errors.push(`红线原文${text.control ? "含无效控制字符" : "必须是非空文本"}`);
  } else if (text.text.length > STANDING_RULES_LIMITS.text) {
    errors.push(`红线原文最多 ${STANDING_RULES_LIMITS.text} 字`);
  }
  if (errors.length) return { ok: false, errors };
  const items = [{ id: STANDING_RULE_ID, title: title.text, text: text.text }];
  const block = standingRulesBlock(items);
  if (block.length > STANDING_RULES_LIMITS.block) {
    return {
      ok: false,
      errors: [`常驻红线展示块过长（${block.length} 字，上限 ${STANDING_RULES_LIMITS.block} 字），请精简后再保存`],
    };
  }
  return { ok: true, items };
}

function snapshotOf(items, source, corrupt = false) {
  return { source, items, corrupt: corrupt === true };
}

/** 读取覆盖层。缺失 → 内置默认；文件损坏/不合法 → 回退默认并标 corrupt。 */
export function loadStandingRules(dir) {
  if (!dir) return snapshotOf(defaultStandingRuleItems(), "builtin");
  const file = join(dir, STANDING_RULES_STORE_FILE);
  if (!existsSync(file)) return snapshotOf(defaultStandingRuleItems(), "builtin");
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    const normalized = normalizeStandingRuleItems(parsed && parsed.items !== undefined ? parsed.items : parsed);
    if (!normalized.ok) return snapshotOf(defaultStandingRuleItems(), "builtin", true);
    return snapshotOf(normalized.items, "custom");
  } catch {
    return snapshotOf(defaultStandingRuleItems(), "builtin", true);
  }
}

function removeFile(dir) {
  try {
    rmSync(join(dir, STANDING_RULES_STORE_FILE), { force: true });
    return true;
  } catch {
    return false;
  }
}

/** 恢复内置默认：删除覆盖层文件（不存在视为成功）；历史提示词/账本不动。 */
export function resetStandingRules(dir) {
  if (!dir) {
    return { ok: false, status: 503, code: "standing_rules_dir_unavailable", error: "没有可用的运行期状态目录，不能恢复默认红线" };
  }
  if (!removeFile(dir)) {
    return { ok: false, status: 503, code: "standing_rules_write_failed", error: "恢复默认红线失败" };
  }
  return { ok: true, standingRules: snapshotOf(defaultStandingRuleItems(), "builtin") };
}

/**
 * 保存/恢复（内容恰好等于内置默认时删除覆盖层）。
 * 同目录临时文件 + rename 原子替换；失败不破坏已有覆盖。
 */
export function saveStandingRules(dir, input) {
  if (!dir) {
    return { ok: false, status: 503, code: "standing_rules_dir_unavailable", error: "没有可用的运行期状态目录，不能保存红线" };
  }
  const normalized = normalizeStandingRuleItems(input);
  if (!normalized.ok) {
    return {
      ok: false,
      status: 422,
      code: "invalid_standing_rules",
      error: normalized.errors.join("；"),
      errors: normalized.errors,
    };
  }
  if (sameDefaultItems(normalized.items)) return resetStandingRules(dir);
  const file = join(dir, STANDING_RULES_STORE_FILE);
  const tmp = join(dir, `.${STANDING_RULES_STORE_FILE}.${process.pid}.${Date.now()}.tmp`);
  try {
    mkdirSync(dir, { recursive: true });
    const payload = JSON.stringify({
      version: STANDING_RULES_STORE_VERSION,
      updatedAt: new Date().toISOString(),
      items: normalized.items,
    }, null, 2) + "\n";
    try {
      writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
      try { chmodSync(tmp, 0o600); } catch { /* 部分文件系统不支持 chmod，不阻断保存 */ }
      renameSync(tmp, file);
    } catch (error) {
      try { rmSync(tmp, { force: true }); } catch { /* 清理失败不覆盖原始错误 */ }
      throw error;
    }
    return { ok: true, standingRules: snapshotOf(normalized.items, "custom") };
  } catch {
    return { ok: false, status: 503, code: "standing_rules_write_failed", error: "保存红线失败，请检查运行期状态目录是否可写" };
  }
}
