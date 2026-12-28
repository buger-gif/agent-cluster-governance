/**
 * attach.js — W41「统一 attach 纳管」纯逻辑：请求校验、adoption 记录、不可逆判定。
 *
 * 本模块不做 I/O、不读全局状态；engine.attachSession 在写状态前调用这里，
 * tools / server 共用同一套规范化与失败结构（spec 0011 §3.1/§3.2/§7）。
 */

export const ATTACH_RISKS = Object.freeze(["r0", "r1", "r2", "r3"]);
export const ATTACH_WRITE_MODES = Object.freeze(["readOnly", "partitioned", "shared"]);
export const ATTACH_STAGES = Object.freeze(["S0", "S1", "S2", "S3", "S4"]);
export const ATTACH_MODES = Object.freeze(["attach", "evidence", "auto"]);
// adoption.mode 还承载 cluster_run 的 "run"（spec 0011 §3.3）；它不是 cluster_attach 的入参。
const ADOPTION_MODES = Object.freeze(["attach", "evidence", "run", "auto"]);

export const ATTACH_LIMITS = Object.freeze({
  objectiveMax: 500,
  unitsMin: 1,
  unitsMax: 64,
  criteriaMax: 20,
  criterionMax: 500,
  labelsMax: 16,
  labelKeyMax: 40,
  sessionIdMax: 200,
});

const IRREVERSIBLE_RISKS = new Set(["r2", "r3"]);
const IRREVERSIBLE_STAGES = new Set(["S3", "S4"]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 字符数按 Unicode 码点计（中文/emoji 不被 UTF-16 代理对重复计数）。 */
function textLength(value) {
  return [...value].length;
}

function failure(code, status, error, reason, fixHints) {
  return { ok: false, code, status, error, reason, fixHints: Array.isArray(fixHints) ? fixHints : [] };
}

/** 从规范化 actor 取会话 id：agent 的 sessionId 字段，或 `agent:<sessionId>` 的 principalId。 */
export function actorSessionOf(actor) {
  if (!actor || typeof actor !== "object") return null;
  if (typeof actor.sessionId === "string" && actor.sessionId.trim()) return actor.sessionId.trim();
  if (typeof actor.principalId === "string") {
    const match = /^agent:(.+)$/.exec(actor.principalId);
    if (match && match[1].trim()) return match[1].trim();
  }
  return null;
}

function cleanString(value) {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * 校验并规范化 cluster_attach 请求。
 * @returns {{ok:true,sessionId:string,objective:string,risk:string,writeMode:string,stage:string,
 *   acceptance:{units:number,independentUnits:number,criteria:string[],verify:boolean},
 *   mode:"attach"|"evidence",labels:Record<string,string>} |
 *   {ok:false,code:string,status:number,error:string,reason:string,fixHints:string[]}}
 */
export function validateAttachRequest(args) {
  const input = isPlainObject(args) ? args : {};
  const sessionId = cleanString(input.sessionId);
  if (!sessionId || textLength(sessionId) > ATTACH_LIMITS.sessionIdMax || /[\u0000-\u001f\u007f]/.test(sessionId)) {
    return failure(
      "invalid_session_id",
      400,
      "sessionId 必须是非空字符串（宿主会话 id）",
      "sessionId 缺失、为空或格式非法",
      ["传入宿主会话 id（子代理/会话的 id），不要传 agent id、runId 或 workspace id"],
    );
  }

  const objective = cleanString(input.objective);
  if (!objective) {
    return failure("invalid_objective", 400, "objective 必须是非空字符串", "objective 缺失或为空白", ["用一句话写明这次要达成的目标（≤500 字）"]);
  }
  if (textLength(objective) > ATTACH_LIMITS.objectiveMax) {
    return failure(
      "invalid_objective",
      400,
      `objective 超过 ${ATTACH_LIMITS.objectiveMax} 字上限`,
      `objective 共 ${textLength(objective)} 字，上限 ${ATTACH_LIMITS.objectiveMax}`,
      [`把 objective 压缩到 ${ATTACH_LIMITS.objectiveMax} 字以内`],
    );
  }

  if (!ATTACH_RISKS.includes(input.risk)) {
    return failure(
      "invalid_risk",
      400,
      "risk 必填，且必须是 r0/r1/r2/r3 之一（无默认值）",
      input.risk === undefined || input.risk === null ? "缺少 risk" : `未知 risk：${JSON.stringify(input.risk)}`,
      ["显式声明 risk：r0 只读 / r1 可逆低风险 / r2 可逆写 / r3 不可逆；插件不替调用方猜"],
    );
  }
  if (!ATTACH_WRITE_MODES.includes(input.writeMode)) {
    return failure(
      "invalid_write_mode",
      400,
      "writeMode 必填，且必须是 readOnly/partitioned/shared 之一（无默认值）",
      input.writeMode === undefined || input.writeMode === null ? "缺少 writeMode" : `未知 writeMode：${JSON.stringify(input.writeMode)}`,
      ["显式声明 writeMode：readOnly 只读 / partitioned 隔离写 / shared 共享写"],
    );
  }
  if (!ATTACH_STAGES.includes(input.stage)) {
    return failure(
      "invalid_stage",
      400,
      "stage 必填，且必须是 S0/S1/S2/S3/S4 之一（无默认值）",
      input.stage === undefined || input.stage === null ? "缺少 stage" : `未知 stage：${JSON.stringify(input.stage)}`,
      ["显式声明采用阶梯 stage：S0 影子 / S1 只读 / S2 可逆写 / S3 受限生产 / S4 自适应"],
    );
  }

  let rawAcceptance = input.acceptance;
  if (rawAcceptance === undefined || rawAcceptance === null) rawAcceptance = {};
  if (!isPlainObject(rawAcceptance)) {
    return failure("invalid_acceptance", 400, "acceptance 必须是对象", "acceptance 不是对象", [
      "传 {units?:1..64, independentUnits?:0..units, criteria?:string[]≤20, verify?:boolean}，或省略使用缺省",
    ]);
  }
  let units = rawAcceptance.units === undefined ? 1 : rawAcceptance.units;
  if (!Number.isInteger(units) || units < ATTACH_LIMITS.unitsMin || units > ATTACH_LIMITS.unitsMax) {
    return failure(
      "invalid_acceptance",
      400,
      `acceptance.units 必须是 ${ATTACH_LIMITS.unitsMin}..${ATTACH_LIMITS.unitsMax} 的整数`,
      `非法 units：${JSON.stringify(rawAcceptance.units)}`,
      ["真实分母不能是 0；units 缺省为 1，最多 64"],
    );
  }
  let independentUnits = rawAcceptance.independentUnits === undefined ? units : rawAcceptance.independentUnits;
  if (!Number.isInteger(independentUnits) || independentUnits < 0 || independentUnits > units) {
    return failure(
      "invalid_acceptance",
      400,
      "acceptance.independentUnits 必须是 0..units 的整数",
      `非法 independentUnits：${JSON.stringify(rawAcceptance.independentUnits)}（units=${units}）`,
      ["independentUnits 不得超过 units；缺省等于 units"],
    );
  }
  let criteria = [];
  if (rawAcceptance.criteria !== undefined && rawAcceptance.criteria !== null) {
    if (!Array.isArray(rawAcceptance.criteria)) {
      return failure("invalid_acceptance", 400, "acceptance.criteria 必须是字符串数组", "criteria 不是数组", [
        `最多 ${ATTACH_LIMITS.criteriaMax} 条、每条不超过 ${ATTACH_LIMITS.criterionMax} 字`,
      ]);
    }
    if (rawAcceptance.criteria.length > ATTACH_LIMITS.criteriaMax) {
      return failure(
        "invalid_acceptance",
        400,
        `acceptance.criteria 最多 ${ATTACH_LIMITS.criteriaMax} 条`,
        `criteria 共 ${rawAcceptance.criteria.length} 条`,
        [`合并验收标准，只保留最关键的 ${ATTACH_LIMITS.criteriaMax} 条以内`],
      );
    }
    for (let i = 0; i < rawAcceptance.criteria.length; i += 1) {
      const item = rawAcceptance.criteria[i];
      const text = cleanString(item);
      if (typeof item !== "string" || !text) {
        return failure("invalid_acceptance", 400, "acceptance.criteria 每条必须是非空字符串", `第 ${i + 1} 条验收标准为空或不是字符串`, [
          "删掉空项；每条用一句可判定的验收标准描述",
        ]);
      }
      if (textLength(text) > ATTACH_LIMITS.criterionMax) {
        return failure(
          "invalid_acceptance",
          400,
          `acceptance.criteria 每条不超过 ${ATTACH_LIMITS.criterionMax} 字`,
          `第 ${i + 1} 条共 ${textLength(text)} 字，上限 ${ATTACH_LIMITS.criterionMax}`,
          [`把第 ${i + 1} 条验收标准压缩到 ${ATTACH_LIMITS.criterionMax} 字以内`],
        );
      }
      criteria.push(text);
    }
  }
  let verify = rawAcceptance.verify === undefined ? false : rawAcceptance.verify;
  if (typeof verify !== "boolean") {
    return failure("invalid_acceptance", 400, "acceptance.verify 必须是布尔值", `非法 verify：${JSON.stringify(rawAcceptance.verify)}`, [
      "verify 缺省 false；attach 节点不派生独立验收节点",
    ]);
  }

  const mode = input.mode === undefined || input.mode === null ? "attach" : input.mode;
  if (!ATTACH_MODES.includes(mode)) {
    return failure("invalid_mode", 400, "mode 必须是 attach、evidence 或 auto 之一", `未知 mode：${JSON.stringify(input.mode)}`, [
      "缺省 attach（事后纳管、继续受治理）；已结束会话的追认用 evidence；auto 仅插件自建会话在投递任务前自动纳管",
    ]);
  }

  let labels = {};
  if (input.labels !== undefined && input.labels !== null) {
    if (!isPlainObject(input.labels)) {
      return failure("invalid_labels", 400, "labels 必须是键值都是字符串的对象", "labels 不是普通对象", [
        `labels 最多 ${ATTACH_LIMITS.labelsMax} 个键，键名 ≤${ATTACH_LIMITS.labelKeyMax} 字，值必须是字符串`,
      ]);
    }
    const entries = Object.entries(input.labels);
    if (entries.length > ATTACH_LIMITS.labelsMax) {
      return failure(
        "invalid_labels",
        400,
        `labels 最多 ${ATTACH_LIMITS.labelsMax} 个键`,
        `labels 共 ${entries.length} 个键`,
        [`只保留最重要的 ${ATTACH_LIMITS.labelsMax} 个以内标签`],
      );
    }
    for (const [key, value] of entries) {
      if (!key || !key.trim() || textLength(key) > ATTACH_LIMITS.labelKeyMax) {
        return failure("invalid_labels", 400, `labels 键名必须是 1..${ATTACH_LIMITS.labelKeyMax} 字的非空字符串`, `非法标签键：${JSON.stringify(key)}`, [
          `缩短或移除标签键 ${JSON.stringify(key)}`,
        ]);
      }
      if (typeof value !== "string") {
        return failure("invalid_labels", 400, "labels 的值必须是字符串", `标签 ${JSON.stringify(key)} 的值不是字符串`, [
          "把标签值改成字符串（数字/布尔请加引号）",
        ]);
      }
      labels[key] = value;
    }
  }

  return {
    ok: true,
    sessionId,
    objective,
    risk: input.risk,
    writeMode: input.writeMode,
    stage: input.stage,
    acceptance: { units, independentUnits, criteria, verify },
    mode,
    labels,
  };
}

/**
 * 构造可审计的 adoption 记录（spec 0011 §3.2）。
 * @param {{mode?:string, actor?:object, now?:string, declared?:{risk?:string,writeMode?:string,stage?:string}}} options
 */
export function buildAdoption({ mode = "attach", actor = null, now = null, declared = {} } = {}) {
  const normalizedMode = ADOPTION_MODES.includes(mode) ? mode : "attach";
  const at = now || new Date().toISOString();
  const kind = actor?.kind === "human" ? "human" : "agent";
  const safeDeclared = declared && typeof declared === "object" ? declared : {};
  return {
    mode: normalizedMode,
    governedFrom: at,
    attachedAt: at,
    attachedBy: {
      kind,
      sessionId: actorSessionOf(actor),
      role: "supervisor",
    },
    preAttachUngoverned: normalizedMode !== "run" && normalizedMode !== "auto",
    evidenceGrade: normalizedMode === "evidence"
      ? "evidence-only"
      : ((normalizedMode === "run" || normalizedMode === "auto") ? "governed" : "attached"),
    declared: {
      risk: safeDeclared.risk ?? null,
      writeMode: safeDeclared.writeMode ?? null,
      stage: safeDeclared.stage ?? null,
    },
  };
}

/** 不可逆声明：risk r2/r3 或 stage S3/S4（spec §1/§3.1；两者任一命中即不可逆）。 */
export function isIrreversibleAttach(declared = {}) {
  return IRREVERSIBLE_RISKS.has(declared?.risk) || IRREVERSIBLE_STAGES.has(declared?.stage);
}

/** 不可逆原因列表：供失败结构 reason / 账本使用。 */
export function irreversibleReasons(declared = {}) {
  const reasons = [];
  if (IRREVERSIBLE_RISKS.has(declared?.risk)) reasons.push(`risk=${declared.risk}`);
  if (IRREVERSIBLE_STAGES.has(declared?.stage)) reasons.push(`stage=${declared.stage}`);
  return reasons;
}
