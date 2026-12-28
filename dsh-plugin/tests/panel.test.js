import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  PANEL_MARKER,
  PANEL_MODEL_MARKER,
  composeClientSource,
  generateClient,
  readSources,
} from "../scripts/build_client.js";

// 构建产物契约（gate --quick 的「面板产物一致性」同口径）：
// lib/client.js 必须是 web/panel.js + web/panel-model.js + client.template.js 的确定性产物，
// 且不得残留模块语法/第三方依赖，面板只做展示与同源 POST。
const root = fileURLToPath(new URL("../", import.meta.url));
const panelSource = readFileSync(new URL("../web/panel.js", import.meta.url), "utf8");
const clientSource = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");

// 面板允许访问的同源路由（与 lib/server.js 契约一致）；新增写入口必须改这里并评审批。
const ALLOWED_API = new Set([
  "/api/answer",
  "/api/approve",
  "/api/bootstrap",
  "/api/campaign",
  "/api/campaign?id=",
  "/api/constraints",
  "/api/control",
  // W70-2/W70-3：归档/放弃/解除归档与预算调整（仅面板验证人类；后端 requireVerifiedHuman 兜底）。
  "/api/campaign/archive",
  "/api/campaign/unarchive",
  "/api/campaign/abandon",
  "/api/campaign/budget/adjust",
  "/api/export",
  // W72：原生子代理（自动纳管）管理动作；同源 POST + 已验证人类，仅操作 live 原生树。
  "/api/native-subagent/message",
  "/api/native-subagent/interrupt",
  "/api/manual",
  "/api/manual?id=",
  "/api/manuals",
  "/api/models",
  "/api/values",
  "/api/standing-rules",
  "/api/capacity",
  "/api/reports/ack",
  "/api/revisions",
  "/api/state",
  "/api/stream",
  "/api/stream-ticket",
  "/api/supervisors/archive",
  // W59：事业群面板删除（软隐藏）与已结束项目负责人名册删除（都仅限本地面板人类）。
  "/api/workspaces/hide",
  "/api/projects/hide",
  "/api/projectOwners/remove",
  // W85：在岗项目负责人名册身份撤销（仅已验证本地面板人类，二次确认 + 必填原因）。
  "/api/projectOwners/revoke",
  // 0045：项目默认并行度限额（仅已验证本地面板人类；只影响之后的新增常驻团队）。
  "/api/projects/parallelism",
  // 0045 首屏瘦身：只读工作台摘要/单项目详情/座位角标，仅 GET + 同源鉴权。
  "/api/workbench",
  "/api/workbench/project",
  "/api/workbench/seat",
]);

function apiPaths(text) {
  return [...text.matchAll(/"(\/api\/[^"]*)"/g)].map((match) => match[1]);
}

describe("lib/client.js 构建产物", () => {
  test("与三份源逐字节一致（--check 等价）", () => {
    const { generated } = generateClient(root);
    assert.equal(clientSource, generated);
    const sources = readSources(root);
    assert.equal(composeClientSource(sources), clientSource);
  });

  test("占位符已替换、无模块语法、模型命名空间在面板之前", () => {
    assert.equal(clientSource.includes(PANEL_MARKER), false);
    assert.equal(clientSource.includes(PANEL_MODEL_MARKER), false);
    assert.doesNotMatch(clientSource, /^\s*(?:import|export)\b/m);
    assert.match(clientSource, /const __AC_PANEL_MODEL = \(function \(\) \{/);
    const modelAt = clientSource.indexOf("const __AC_PANEL_MODEL");
    const panelAt = clientSource.indexOf(panelSource.trimEnd());
    assert.ok(modelAt >= 0, "缺少模型命名空间");
    assert.ok(panelAt > modelAt, "面板源码必须在模型命名空间之后");
    assert.equal(clientSource.split(panelSource.trimEnd()).length - 1, 1, "面板源码应只内联一次");
  });

  test("0012 面板能力已进入产物：项目负责人卡 / duty / 交付 / P0 红点", () => {
    for (const marker of [
      "renderProjectOwnerSection",
      "renderDutySection",
      "renderDeliveredSection",
      "ac-p0-dot",
      "data-delivery-state",
      "duty-row",
      "projectOwnerField",
      "wakeMisses",
      "budgetInfo",
    ]) {
      assert.ok(panelSource.includes(marker.split("\\")[0]), "面板源缺少 " + marker);
      assert.ok(clientSource.includes(marker.split("\\")[0]), "产物缺少 " + marker);
    }
  });

  test("只做展示与同源 POST：不新增 accept/deliver/projectOwner 写路由", () => {
    assert.doesNotMatch(panelSource, /\/api\/(accept|deliver|reject)\b/);
    assert.doesNotMatch(panelSource, /\/api\/projectOwner\b/);
    const unknown = apiPaths(panelSource).filter((path) => !ALLOWED_API.has(path));
    assert.deepEqual(unknown, [], "面板引用了未登记的同源路由：" + unknown.join("、"));
  });

  test("零第三方依赖：面板无 import/require/CDN", () => {
    assert.doesNotMatch(panelSource, /^\s*import\b/m);
    assert.doesNotMatch(panelSource, /require\(/);
    assert.doesNotMatch(panelSource, /https?:\/\/[^\s"']+\.(?:js|css)/);
    assert.match(panelSource, /原生 DOM/);
  });
});
