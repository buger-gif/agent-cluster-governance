import assert from "node:assert/strict";
import test from "node:test";
import { createPublicTools } from "../lib/public-surface.js";

test("公开 cluster_peers 的 directory 输出含可达 leadId（不能只剩数量摘要）", () => {
  const tool = createPublicTools({ engine: {}, version: "test" })
    .find((definition) => definition.name === "cluster_peers");
  assert.ok(tool);
  const rendered = tool.output.render({}, {
    ok: true,
    count: 1,
    self: { leadId: "projectOwner:projectOwner_self:aaaaaaaaaaaa", role: "projectOwner" },
    peers: [{ leadId: "projectOwner:projectOwner_peer:bbbbbbbbbbbb", role: "projectOwner", title: "Peer project" }],
    text: "active peer 1 个（self=projectOwner:projectOwner_self:aaaaaaaaaaaa）。",
  }).map((part) => part.text).join("\n");
  assert.match(rendered, /projectOwner:projectOwner_peer:bbbbbbbbbbbb/);
  assert.match(rendered, /Peer project/);
});

test("公开 cluster_peers 的 inbox 输出仍走收件箱原文渲染", () => {
  const tool = createPublicTools({ engine: {}, version: "test" })
    .find((definition) => definition.name === "cluster_peers");
  const rendered = tool.output.render({ action: "inbox" }, {
    ok: true,
    entries: [],
    count: 0,
    text: "peer 抄送收件箱共 0 条（limit=20）",
  }).map((part) => part.text).join("\n");
  assert.match(rendered, /peer 抄送收件箱共 0 条/);
});
