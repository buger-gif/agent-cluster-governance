/**
 * values-store.js — 六条价值观（全员基线）的运行期人工覆盖层。
 *
 * 默认内容仍来自 values-core.js 的内置常量；本模块只把人通过面板保存的六张卡片
 * 覆盖层写到运行期状态目录 `<overridesDir>/values.json`（原子写、0600），不写仓库、
 * 不重写历史 campaign / 节点提示词 / 账本。覆盖只影响保存之后重新生成的提示词。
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
  VALUES_CORE_IDS,
  defaultValuesCards,
  valuesCoreBlock,
} from "./values-core.js";

export const VALUES_STORE_FILE = "values.json";
export const VALUES_STORE_VERSION = 1;
export const VALUES_LIMITS = Object.freeze({
  name: 60,
  core: 160,
  behaviors: 8,
  behavior: 400,
  counter: 160,
  block: 4000,
});

export function defaultValueItems() {
  return defaultValuesCards();
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function textField(value) {
  if (typeof value !== "string") return { ok: false };
  // 单行化：统一换行/制表并压缩空白，避免人为换行破坏基线块的行结构。
  const text = value.replace(/\s+/g, " ").trim();
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text)) return { ok: false, control: true };
  return { ok: true, text };
}

function sameDefaultItems(items) {
  const defaults = defaultValuesCards();
  try {
    return JSON.stringify(items) === JSON.stringify(defaults.map((item) => ({
      id: item.id,
      name: item.name,
      core: item.core,
      behaviors: item.behaviors,
      counter: item.counter,
    })));
  } catch {
    return false;
  }
}

/**
 * 校验并归位六条卡片。只接受数组或 `{items:[...]}`；失败时返回面向人的错误，
 * 不包含路径/堆栈。成功返回固定顺序（values-core 的 id 顺序）的规范化副本。
 */
export function normalizeValuesItems(input) {
  const raw = Array.isArray(input)
    ? input
    : (isPlainObject(input) && Array.isArray(input.items) ? input.items : null);
  if (!raw) return { ok: false, errors: ["价值观必须是一个六条卡片数组"] };
  if (raw.length !== VALUES_CORE_IDS.length) {
    return { ok: false, errors: [`必须正好六条价值观（收到 ${raw.length} 条）`] };
  }
  const byId = new Map();
  const errors = [];
  raw.forEach((item, index) => {
    const where = `第 ${index + 1} 条：`;
    if (!isPlainObject(item)) {
      errors.push(`${where}必须是对象`);
      return;
    }
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!VALUES_CORE_IDS.includes(id)) {
      errors.push(`${where}未知的价值观 id「${String(id).slice(0, 40)}」`);
      return;
    }
    if (byId.has(id)) {
      errors.push(`${where}价值观 id 重复「${id}」`);
      return;
    }
    const name = textField(item.name);
    const core = textField(item.core);
    // 反例可留空（省略等价于空字符串）；其余字段仍必须是文本。
    const counter = item.counter === undefined || item.counter === null
      ? { ok: true, text: "" }
      : textField(item.counter);
    if (!name.ok || !name.text) {
      errors.push(`${where}名称${name.control ? "含无效控制字符" : "必须是非空文本"}`);
    } else if (name.text.length > VALUES_LIMITS.name) {
      errors.push(`${where}名称最多 ${VALUES_LIMITS.name} 字`);
    }
    if (!core.ok || !core.text) {
      errors.push(`${where}核心句${core.control ? "含无效控制字符" : "必须是非空文本"}`);
    } else if (core.text.length > VALUES_LIMITS.core) {
      errors.push(`${where}核心句最多 ${VALUES_LIMITS.core} 字`);
    }
    if (!Array.isArray(item.behaviors)) {
      errors.push(`${where}可观察行为必须是文本数组`);
    } else {
      if (item.behaviors.length > VALUES_LIMITS.behaviors) {
        errors.push(`${where}可观察行为最多 ${VALUES_LIMITS.behaviors} 条`);
      }
      item.behaviors.forEach((behavior, behaviorIndex) => {
        const parsed = textField(behavior);
        if (!parsed.ok || !parsed.text) {
          errors.push(`${where}可观察行为第 ${behaviorIndex + 1} 条${parsed.control ? "含无效控制字符" : "必须是非空文本"}`);
        } else if (parsed.text.length > VALUES_LIMITS.behavior) {
          errors.push(`${where}可观察行为第 ${behaviorIndex + 1} 条最多 ${VALUES_LIMITS.behavior} 字`);
        }
      });
    }
    if (!counter.ok) {
      errors.push(`${where}反例${counter.control ? "含无效控制字符" : "必须是文本"}`);
    } else if (counter.text.length > VALUES_LIMITS.counter) {
      errors.push(`${where}反例最多 ${VALUES_LIMITS.counter} 字`);
    }
    if (errors.length) return;
    byId.set(id, {
      id,
      name: name.text,
      core: core.text,
      behaviors: item.behaviors.map((behavior) => textField(behavior).text),
      counter: counter.text,
    });
  });
  if (errors.length) return { ok: false, errors: errors.slice(0, 24) };
  const items = VALUES_CORE_IDS.map((id) => byId.get(id)).filter(Boolean);
  if (items.length !== VALUES_CORE_IDS.length) {
    return { ok: false, errors: [`六条价值观必须齐全（缺少：${VALUES_CORE_IDS.filter((id) => !byId.has(id)).join("、")}）`] };
  }
  const block = valuesCoreBlock(items);
  if (block.length > VALUES_LIMITS.block) {
    return { ok: false, errors: [`六条价值观全文过长（${block.length} 字，上限 ${VALUES_LIMITS.block} 字），请精简后再保存`] };
  }
  return { ok: true, items };
}

function snapshotOf(items, source, corrupt = false) {
  return { source, items, corrupt: corrupt === true };
}

/**
 * 读取覆盖层。缺失 → 内置默认；文件损坏/不合法 → fail-safe 回退内置默认并标 corrupt，
 * 不让提示词生成因坏文件抛错。
 */
export function loadValues(dir) {
  if (!dir) return snapshotOf(defaultValueItems(), "builtin");
  const file = join(dir, VALUES_STORE_FILE);
  if (!existsSync(file)) return snapshotOf(defaultValueItems(), "builtin");
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    const normalized = normalizeValuesItems(parsed && parsed.items !== undefined ? parsed.items : parsed);
    if (!normalized.ok) return snapshotOf(defaultValueItems(), "builtin", true);
    return snapshotOf(normalized.items, "custom");
  } catch {
    return snapshotOf(defaultValueItems(), "builtin", true);
  }
}

function removeFile(dir) {
  try {
    rmSync(join(dir, VALUES_STORE_FILE), { force: true });
    return true;
  } catch {
    return false;
  }
}

/** 恢复内置默认：删除覆盖层文件（不存在视为成功）；历史提示词/账本不动。 */
export function resetValues(dir) {
  if (!dir) {
    return { ok: false, status: 503, code: "values_dir_unavailable", error: "没有可用的运行期状态目录，不能恢复默认价值观" };
  }
  if (!removeFile(dir)) {
    return { ok: false, status: 503, code: "values_write_failed", error: "恢复默认价值观失败" };
  }
  return { ok: true, values: snapshotOf(defaultValueItems(), "builtin") };
}

/**
 * 保存/恢复（保存内容恰好等于内置默认时删除覆盖层）。
 * 写入用同目录临时文件 + rename 原子替换；失败不破坏已有覆盖。
 */
export function saveValues(dir, input) {
  if (!dir) {
    return { ok: false, status: 503, code: "values_dir_unavailable", error: "没有可用的运行期状态目录，不能保存价值观" };
  }
  const normalized = normalizeValuesItems(input);
  if (!normalized.ok) {
    return {
      ok: false,
      status: 422,
      code: "invalid_values",
      error: normalized.errors.join("；"),
      errors: normalized.errors,
    };
  }
  if (sameDefaultItems(normalized.items)) {
    return resetValues(dir);
  }
  const file = join(dir, VALUES_STORE_FILE);
  const tmp = join(dir, `.${VALUES_STORE_FILE}.${process.pid}.${Date.now()}.tmp`);
  try {
    mkdirSync(dir, { recursive: true });
    const payload = JSON.stringify({
      version: VALUES_STORE_VERSION,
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
    return { ok: true, values: snapshotOf(normalized.items, "custom") };
  } catch {
    // 不把内部路径/堆栈回给面板；需要排查时由调用方日志处理。
    return { ok: false, status: 503, code: "values_write_failed", error: "保存价值观失败，请检查运行期状态目录是否可写" };
  }
}
