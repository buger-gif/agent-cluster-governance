import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const SKILL = readFileSync(new URL("../skill/agent-cluster/SKILL.md", import.meta.url), "utf8");

test("0046：SKILL 写清负责人/Leader/worker 边界与逐 claim 认领循环", () => {
  assert.match(SKILL, /^## 团队$/m);
  assert.match(SKILL, /^## 复核$/m);
  for (const re of [
    /负责人不直接 `next`\/`complete`/,
    /`cluster_team` 只有项目负责人可用/,
    /owner 是角色，不是某个 session\/attempt/,
    /换 attempt 或会话接续同一个 task id，保留证据、边界与旧 attempt 记录，不另建重复任务/,
    /常驻 Leader 固定会话只能 `cluster_task` 的 `list\/view\/next\/complete\/report\/stop` 与本人 claim/,
    /Leader 用 `next` 原子领取并回 `claimId`，`complete` 以 `delivered\|blocked\|released` 交回/,
    /执行实体只有 `session` 和 `subagent`/,
    /生产者与独立 verifier 必须是不同的执行实体/,
    /原生 `subagent`（默认工作区可写、只带干活工具/,
    /默认只读，`writeScope` 未给就不能写/,
    /证据先行：给可回查证据指针/,
    /`auto`（默认）/,
    /`view` 传 `taskId`，或只传 `teamId` 查团队状态与汇报/,
    /`list` 看本工作区未终态任务[^\n]*`status` 过滤/,
    /仅在这些理由停手/,
  ]) assert.match(SKILL, re, `角色边界与认领循环说明缺：${re}`);
});
