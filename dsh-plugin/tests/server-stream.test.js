import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PanelServer } from "../lib/server.js";

function mountStream(entries, lastEventId) {
  let listener = null;
  const engine = {
    subscribe(fn) { listener = fn; return () => {}; },
    ledger() { return entries; },
    store: { entries },
  };
  const server = new PanelServer({ ctx: {}, engine, config: {}, logger: () => {} });
  const req = new EventEmitter();
  req.headers = lastEventId === undefined ? {} : { "last-event-id": String(lastEventId) };
  req.url = "/api/stream";
  let out = "";
  const res = { writeHead() {}, write(chunk) { out += chunk; }, end() {}, writableLength: 0 };
  const saved = globalThis.setInterval;
  globalThis.setInterval = () => ({ unref() {} });
  try { server.stream(req, res); } finally { globalThis.setInterval = saved; }
  return { out: () => out, emit: (event) => listener && listener(event) };
}

test("SSE：事件带账本 seq；断线重连按 Last-Event-ID 补发漏掉的事件", () => {
  const entries = [1, 2, 3, 4].map((seq) => ({ seq, kind: "k" + seq, campaignId: "c1", at: "t" + seq }));
  const { out, emit } = mountStream(entries, 2);
  const text = out();
  assert.match(text, /id: 3\nevent: campaign\ndata: \{"type":"replay"/);
  assert.match(text, /id: 4\nevent: campaign/);
  const before = text.length;
  emit({ type: "campaign", kind: "live", campaignId: "c1" });
  const after = out();
  assert.ok(after.length > before, "实时事件必须继续推送");
  assert.match(after.slice(before), /id: 5\nevent: campaign/);
});

test("SSE：没有 Last-Event-ID 时不补发，只给 hello + 实时事件", () => {
  const entries = [{ seq: 1, kind: "a", campaignId: "c1", at: "t1" }];
  const { out, emit } = mountStream(entries);
  const text = out();
  assert.ok(!/type":"replay"/.test(text));
  emit({ type: "campaign", kind: "live", campaignId: "c1" });
  assert.match(out().slice(text.length), /event: campaign/);
});
