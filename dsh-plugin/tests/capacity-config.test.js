/**
 * capacity-config.test.js — 人类在面板「资源 → 并行度」改 effectiveK 的落盘与生效。
 */
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { ClusterEngine } from "../lib/engine.js";
import { LedgerStore } from "../lib/ledger.js";
import { withTempDir } from "./fake-runner.mjs";

const MODEL_CATALOG = [{ provider: "moonshot", model: "kimi-k3", name: "Kimi K3", tier: 3 }];

function makeEngine(dir, { config = {} } = {}) {
  return new ClusterEngine({ get: () => null }, {
    store: new LedgerStore(dir),
    runner: {},
    config: { modelCatalog: MODEL_CATALOG, ...config },
    logger: () => {},
  });
}

test("capacity：setCapacity 持久化并在 scheduler 生效；非法值 422；重启后读回", async () => {
  const { dir, cleanup } = withTempDir("agent-cluster-cap-");
  try {
    const engine = makeEngine(dir);
    await engine.init();
    assert.equal(engine.setCapacity({ effectiveK: 0 }).code, "capacity_invalid");
    assert.equal(engine.setCapacity({ effectiveK: 5000 }).code, "capacity_invalid");
    const ok = engine.setCapacity({ effectiveK: 10, actor: { id: "human:local" } });
    assert.equal(ok.ok, true);
    assert.equal(ok.effectiveK, 10);
    assert.equal(engine.capacitySnapshot().effectiveK, 10);
    const saved = JSON.parse(fs.readFileSync(`${dir}/capacity.json`, "utf8"));
    assert.equal(saved.effectiveK, 10);
    assert.equal(saved.updatedBy, "human:local");

    // 重启：新 engine 读同一目录，capacity.json 覆盖配置默认值。
    const reopened = makeEngine(dir);
    await reopened.init();
    assert.equal(reopened.capacitySnapshot().effectiveK, 10);
  } finally {
    cleanup();
  }
});
