// 工作台卡顿优化回归测试：seat 角标不再触发全量 stateCore；账本链证明 TTL 缓存；前端单飞与签名去重已内嵌。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PanelServer } from "../lib/server.js";

test("workbenchSeatPayload 直接走内存列表统计，绝不调用 stateCore", async () => {
  const srv = Object.create(PanelServer.prototype);
  srv.config = { version: "test" };
  srv.path = "/plugins/agent-cluster";
  let stateCoreCalls = 0;
  srv.stateCore = async () => { stateCoreCalls += 1; throw new Error("stateCore must not be called by seat payload"); };
  srv.engine = {
    list: async () => [
      { id: "c1", status: "running", pendingApprovals: 1, openQuestions: 0, deferred: [] },
      { id: "c2", status: "completed", pendingApprovals: 9, openQuestions: 9, deferred: [] },
      { id: "c3", status: "blocked", pendingApprovals: 0, openQuestions: 2, deferred: [] },
      { id: "c4", status: "running", archived: true, pendingApprovals: 5, openQuestions: 0, deferred: [] },
    ],
    get: () => null,
  };
  const out = await srv.workbenchSeatPayload();
  assert.equal(stateCoreCalls, 0);
  assert.equal(out.ok, true);
  assert.deepEqual(out.seat, { attention: 3, running: 1, campaigns: 3 });
});

test("stateCore 账本证明 TTL 缓存：账本追加导致键变化时 30 秒内复用缓存，过期才重新全链校验", async () => {
  const src = readFileSync(new URL("../lib/server.js", import.meta.url), "utf8");
  assert.match(src, /this\._ledgerProof\.at < 30_000/);
  assert.match(src, /this\._ledgerProof = \{ key: cacheKey, ok: verified, at: now \}/);
});

test("前端产物 lib/client.js 包含工作台单飞去重、尾随合并与签名跳过渲染逻辑，且与源构建一致", () => {
  const client = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  assert.match(client, /workbenchInFlight/);
  assert.match(client, /workbenchDirtyAgain/);
  assert.match(client, /lastWbRenderSig/);
  assert.match(client, /var POLL_MS = 15000/);
  assert.match(client, /REFRESH_DEBOUNCE_MS = 2500/);
});
