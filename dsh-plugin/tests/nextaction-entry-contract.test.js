import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicTools } from "../lib/public-surface.js";

const LIB_DIR = fileURLToPath(new URL("../lib/", import.meta.url));

function publicToolActions() {
  const tools = createPublicTools({ engine: {}, stateDir: null });
  const map = new Map();
  for (const tool of tools) {
    const action = tool?.parameters?.properties?.action;
    if (Array.isArray(action?.enum)) map.set(tool.name, new Set(action.enum));
  }
  return map;
}

function lineOf(source, index) {
  return source.slice(0, index).split("\n").length;
}

function entryToolBlocks(source) {
  const blocks = [];
  const re = /\{\s*tool:\s*"([^"]+)",\s*args:\s*\{/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    const argsStart = match.index + match[0].length - 1;
    let depth = 0;
    let end = -1;
    for (let i = argsStart; i < source.length; i += 1) {
      if (source[i] === "{") depth += 1;
      else if (source[i] === "}") {
        depth -= 1;
        if (depth === 0) { end = i + 1; break; }
      }
    }
    assert.ok(end > argsStart, `nextAction.entry args 块未闭合（${match[1]} @${lineOf(source, match.index)}）`);
    const argsText = source.slice(argsStart, end);
    const action = argsText.match(/\baction:\s*"([^"]+)"/);
    blocks.push({
      tool: match[1],
      action: action ? action[1] : null,
      line: lineOf(source, match.index),
      file: null,
    });
  }
  return blocks;
}

test("NR-P2-2：lib 中所有 nextAction.entry 的 tool/action 必须落在公开工具及其公开 enum 内", () => {
  const allowed = publicToolActions();
  assert.deepEqual([...allowed.keys()].sort(), ["cluster_peers", "cluster_task", "cluster_team", "cluster_user_action"]);
  assert.equal(createPublicTools({ engine: {}, stateDir: null }).some((tool) => tool.name === "cluster_peer_send" && !tool?.parameters?.properties?.action), true, "cluster_peer_send 无 action 参数，不参与 action 契约");
  assert.ok(allowed.get("cluster_task").has("list") && !allowed.get("cluster_task").has("team_list"), "cluster_task 不存在 team_list action");
  assert.ok(allowed.get("cluster_team").has("list"), "cluster_team list 是公开合法动作");

  const findings = [];
  let scanned = 0;
  for (const name of readdirSync(LIB_DIR).filter((file) => file.endsWith(".js")).sort()) {
    if (name === "client.js") continue; // 生成产物，不手改；其源件在下方按真实文件扫描。
    const file = join(LIB_DIR, name);
    const source = readFileSync(file, "utf8");
    for (const entry of entryToolBlocks(source)) {
      scanned += 1;
      const actions = allowed.get(entry.tool);
      if (!actions) findings.push(`${name}:${entry.line} tool=${entry.tool} 不是公开工具`);
      else if (!entry.action) findings.push(`${name}:${entry.line} tool=${entry.tool} 缺字面 action`);
      else if (!actions.has(entry.action)) findings.push(`${name}:${entry.line} ${entry.tool}.${entry.action} 不在公开 enum（${[...actions].join("/")}）`);
    }
  }
  assert.ok(scanned >= 20, `应扫描到真实 nextAction.entry 定义（实际 ${scanned}）`);
  assert.deepEqual(findings, [], findings.join("\n"));
});
