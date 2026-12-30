/**
 * w77-timer-closure.test.js — W77/W78：自己管理的定时任务「完结即关闭」。
 *
 * W78 更正（W79 再更正）：schedule_edit 的 action 只有 update|delete；暂停/恢复是 active:false/true，不是 pause/resume action。
 * 完结口径分「交付物/工单跟进型」与「持续职责/周期节拍型」两类；
 * 术语统一为行为纪律（必须遵守、非工具/状态机自动强制的硬闸门）。
 * 不新增工具 schema/引擎/调度器。
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { SKILL_VERSION, RUNTIME_CAPABILITIES, parseSkillVersion } from "../lib/runtime-info.js";
import { createClusterTools } from "../lib/tools.js";

const SKILL = readFileSync(new URL("../skill/agent-cluster/SKILL.md", import.meta.url), "utf8");
const LEAD = readFileSync(new URL("../skill/manuals/lead.md", import.meta.url), "utf8");
const LIB_DIR = fileURLToPath(new URL("../lib/", import.meta.url));

function sectionOf(text, heading) {
  const start = text.indexOf(heading);
  assert.ok(start >= 0, `缺少小节：${heading}`);
  const next = text.indexOf("\n## ", start + heading.length);
  return text.slice(start, next > 0 ? next : undefined);
}

test("W77/W78/0041: 默认 SKILL 退出 §0.3 定时长课，边界/停止/值守不变量接管", () => {
  assert.ok(!SKILL.includes("## 0.3 项目负责人自我管理"), "旧 §0.3 自我调度长课退出默认提示词");
  for (const old of ["完结即关闭", "调频或改时用", "交付物／工单跟进型", "持续职责／周期节拍型"]) {
    assert.ok(!SKILL.includes(old), `旧定时长课残留：${old}`);
  }
  // 复用同一组 0041 不变量：边界是预算/时限，停止要留断点，不拿心跳当进展。
  assert.match(SKILL, /预算与时限是边界/);
  assert.match(SKILL, /硬墙或显式\s*`?stop`?\s*后不再派发/);
  assert.match(SKILL, /`boundary\.maxTokens` 软上限只告警/);
  assert.match(SKILL, /`boundary\.deadlineAt` 是硬上限/);
  assert.match(SKILL, /仅在这些理由停手[^\n]*doneWhen[^\n]*真人明确叫停[^\n]*硬墙或时限到/);
  assert.match(SKILL, /停手写清断点[^\n]*残留[^\n]*下一动作[^\n]*负责人[^\n]*恢复条件/);
  assert.match(SKILL, /工作池枯竭或租约到期/);
  assert.match(LEAD, /不拿忙碌或过期证据当进展/);
});

test("W77/W78/0041: watch 值守按 schedule 字段推导；负责人/Leader 协作与派工边界保持现行", () => {
  assert.match(SKILL, /带 `schedule` 是 `watch` 值守/);
  assert.match(SKILL, /带 `gates` 才等真人关口（`gated`）/);
  assert.match(SKILL, /原生 `subagent`（默认工作区可写、只带干活工具/);
  assert.match(SKILL, /跨区\/普通外部会话用 `session_send`（配 `session_list`）；集群治理 active peer\/其他区负责人优先 `cluster_peer_send`（`cluster_peers` 查目录）/);
  assert.match(SKILL, /`cluster_team` 只有项目负责人可用/);
  assert.match(SKILL, /常驻 Leader 固定会话只能 `cluster_task` 的 `list\/view\/next\/complete\/report\/stop`/);
  assert.match(SKILL, /价值观短句由插件按角色自动注入，派工不手抄价值观/);
});

test("W77/W78: 定时行为纪律在现行 SKILL；内部版本元数据仍在且正文无可见版本/工单号/日期；无新增定时工具/引擎", () => {
  assert.equal(SKILL_VERSION, "45");
  assert.equal(RUNTIME_CAPABILITIES.skillVersion, "45");
  assert.equal(parseSkillVersion(SKILL), null, "现行 SKILL 不再用头部版本号");
  assert.match(SKILL, /^# 集群治理 · 项目负责人手册$/m);
  assert.equal(/^# 集群治理 · 项目负责人手册（agent-cluster v\d+）$/m.test(SKILL), false);
  assert.ok(!/\bW\d+\b|20\d{2}-\d{2}-\d{2}|(?<![A-Za-z0-9_-])v\d+(?:[–-]v?\d+)?(?![A-Za-z0-9_])/.test(SKILL), "SKILL 不得写工单号/日期/可见版本");
  const panel = readFileSync(new URL("../web/panel.js", import.meta.url), "utf8");
  const client = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  for (const [name, source] of [["web/panel.js", panel], ["lib/client.js", client]]) {
    assert.ok(source.includes("口径来源：内置 values 手册（values-core）· 六卡展示；注入按角色精选 core 短句"), `${name} 缺当前来源标签`);
    assert.ok(!/口径来源：[^"']*v\d+/.test(source), `${name} 来源标签仍暴露版本号`);
  }
  // 行为纪律：插件治理工具面没有新增 schedule_* 工具，lib 下没有定时调度器实现。
  const toolNames = createClusterTools({ engine: {} }).map((tool) => tool.name);
  assert.equal(toolNames.some((name) => name.startsWith("schedule_")), false, "不得新增 schedule_* 治理工具");
  const scheduleFiles = readdirSync(LIB_DIR).filter((name) => /schedule|timer/i.test(name));
  assert.deepEqual(scheduleFiles, [], "不得新增定时/调度引擎代码文件");
});
