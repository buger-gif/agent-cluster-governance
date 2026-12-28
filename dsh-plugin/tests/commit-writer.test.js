import assert from "node:assert/strict";
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync,
  renameSync, statSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  CommitError, CommitWriter, LockError, QuarantineError,
  assertRevisionId, assertSafeId, assertSafeRelativePath,
} from "../lib/commit-writer.js";
import {
  CAMPAIGN_TOMBSTONES_FILE, buildCampaignTombstones, serializeCampaignTombstones,
} from "../lib/campaign-tombstones.js";
import { canonicalJson, sha256 } from "../lib/ledger.js";
import { makeTmpState } from "./helpers/tmp-state.mjs";

const FIXED = "2026-01-01T00:00:00.000Z";
const NOW = () => new Date(FIXED);

async function withState(fn, prefix = "agent-cluster-commit-writer-") {
  const tmp = makeTmpState({ prefix });
  try {
    await fn(tmp.dir);
  } finally {
    tmp.cleanup();
  }
}

function makeWriter(dir, options = {}) {
  return new CommitWriter({
    stateDir: dir,
    instanceId: options.instanceId,
    io: options.io,
    now: options.now || NOW,
  });
}

function instanceDir(dir, instanceId = "default") {
  return join(dir, "instances", instanceId);
}

function ledgerPath(dir, instanceId = "default") {
  return join(instanceDir(dir, instanceId), "ledger.jsonl");
}

function statePath(dir, instanceId = "default") {
  return join(instanceDir(dir, instanceId), "state.json");
}

function readState(dir, instanceId = "default") {
  return JSON.parse(readFileSync(statePath(dir, instanceId), "utf8"));
}

function ledgerLines(dir, instanceId = "default") {
  const path = ledgerPath(dir, instanceId);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function revisionSpec(content, executionRevision = "er_abc") {
  return { kind: "revision", executionRevision, content };
}

function projectionOf(campaignId, status = "running") {
  return {
    campaign: { id: campaignId, objective: "demo", status, nodes: [], units: [] },
    state: { id: campaignId, status, updatedAt: FIXED },
  };
}

const TOMBSTONE_DIGEST = "b".repeat(64);

function tombstonesPath(dir, instanceId = "default") {
  return join(instanceDir(dir, instanceId), CAMPAIGN_TOMBSTONES_FILE);
}

function campaignSnapshotPath(dir, campaignId, instanceId = "default") {
  return join(instanceDir(dir, instanceId), "campaigns", `${campaignId}.json`);
}

function tombstoneDoc(ids, options = {}) {
  return buildCampaignTombstones({
    instanceId: options.instanceId || "default",
    planDigest: TOMBSTONE_DIGEST,
    updatedAt: options.updatedAt || FIXED,
    campaignIds: ids,
  });
}

function writeTombstones(dir, ids, options = {}) {
  writeFileSync(tombstonesPath(dir, options.instanceId), serializeCampaignTombstones(tombstoneDoc(ids, options)), "utf8");
}

function fileSha256(path) {
  return sha256(readFileSync(path, "utf8"));
}

/** 实例目录全树（路径 + 内容哈希），用于断言失败路径没有产生任何写入/改动。 */
function treeFingerprint(root) {
  const out = [];
  const walk = (current) => {
    let entries = [];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(`${full}:${fileSha256(full)}`);
    }
  };
  walk(root);
  return out;
}

function commitWithProjection(writer, campaignId, options = {}) {
  return writer.commit({
    campaignId,
    ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    objects: [revisionSpec({ campaign: campaignId }, "er_one")],
    projection: {
      campaign: {
        id: campaignId,
        objective: `demo-${campaignId}`,
        status: "completed",
        workspaceId: "ws-shared",
        workspace: { id: "ws-shared", path: "/shared/ws" },
        nodes: [],
        units: [],
      },
      state: { id: campaignId, status: "completed", updatedAt: FIXED },
    },
  });
}

/** 篡改首条账本记录 payload 让 hash 链失效（用于进入只读 quarantine 分支）。 */
function tamperLedgerChain(dir, instanceId = "default") {
  const path = ledgerPath(dir, instanceId);
  const lines = readFileSync(path, "utf8").trim().split("\n");
  const entry = JSON.parse(lines[0]);
  entry.payload.tampered = true;
  lines[0] = JSON.stringify(entry);
  const tampered = `${lines.join("\n")}\n`;
  writeFileSync(path, tampered, "utf8");
  return tampered;
}

test("commit: 不可变对象 → ledger → 投影/state 顺序落盘且可读回", async () => {
  await withState((dir) => {
    const writer = makeWriter(dir, { instanceId: "inst1" });
    writer.init();
    const revisionContent = { id: "er_abc", objective: "demo" };
    const revisionText = canonicalJson(revisionContent);
    const result = writer.commit({
      campaignId: "c1",
      kind: "revision.committed",
      payload: { objective: "demo" },
      objects: [
        revisionSpec(revisionContent),
        { kind: "result", nodeId: "n1", attemptId: "a1", content: { ok: true } },
        { kind: "blob", content: { payload: "x" } },
      ],
      projection: projectionOf("c1"),
      idempotencyKey: "req_1",
    });

    assert.equal(result.committed, true);
    assert.equal(result.replayed, false);
    assert.equal(result.seq, 1);
    assert.match(result.head, /^[0-9a-f]{64}$/);
    assert.equal(result.objects.length, 3);

    const lines = ledgerLines(dir, "inst1");
    assert.equal(lines.length, 1);
    assert.equal(lines[0].seq, 1);
    assert.equal(lines[0].hash, result.head);
    assert.equal(lines[0].prevHash, "");
    assert.equal(lines[0].payload.objects.length, 3);
    assert.equal(lines[0].payload.idempotencyKey, "req_1");

    const revisionPath = join(instanceDir(dir, "inst1"), "campaigns", "c1", "revisions", "er_abc.json");
    assert.equal(readFileSync(revisionPath, "utf8"), revisionText);
    assert.deepEqual(writer.getRevision("c1", "er_abc"), revisionContent);
    assert.deepEqual(writer.getResult("c1", "n1", "a1"), { ok: true });

    const blob = result.objects.find((object) => object.kind === "blob");
    assert.equal(blob.path, `blobs/sha256/${sha256(canonicalJson({ payload: "x" }))}.json`);

    const campaign = writer.getCampaign("c1");
    assert.equal(campaign.id, "c1");
    assert.equal(campaign.updatedAt, FIXED);
    assert.equal(campaign.objective, "demo");

    const state = readState(dir, "inst1");
    assert.equal(state.version, 3);
    assert.equal(state.instanceId, "inst1");
    assert.equal(state.head, result.head);
    assert.equal(state.seq, 1);
    assert.equal(state.campaigns.c1.status, "running");
    assert.equal(writer.status().projectionDirty, false);

    const closed = writer.close();
    assert.equal(closed.released, true);
    assert.equal(existsSync(join(instanceDir(dir, "inst1"), "writer.lock")), false);
  });
});

test("commit: 相同 idempotencyKey 重放不追加 ledger、不改 head", async () => {
  await withState((dir) => {
    const writer = makeWriter(dir);
    writer.init();
    const first = writer.commit({ campaignId: "c1", idempotencyKey: "req_1", objects: [revisionSpec({ n: 1 })] });
    const replay = writer.commit({
      campaignId: "c1",
      idempotencyKey: "req_1",
      objects: [revisionSpec({ n: 2 })],
      projection: projectionOf("c1", "done"),
    });
    assert.equal(replay.replayed, true);
    assert.equal(replay.head, first.head);
    assert.equal(replay.seq, 1);
    assert.equal(ledgerLines(dir).length, 1);
    assert.deepEqual(writer.getRevision("c1", "er_abc"), { n: 1 });
    assert.equal(writer.getCampaign("c1"), null);
    writer.close();
  });
});

test("commit: idempotencyKey 跨 campaign 复用 → idempotency_conflict", async () => {
  await withState((dir) => {
    const writer = makeWriter(dir);
    writer.init();
    writer.commit({ campaignId: "c1", idempotencyKey: "req_1" });
    assert.throws(
      () => writer.commit({ campaignId: "c2", idempotencyKey: "req_1" }),
      (error) => error instanceof CommitError && error.code === "idempotency_conflict",
    );
    assert.equal(ledgerLines(dir).length, 1);
    writer.close();
  });
});

test("lock: 第二写者被拒绝；释放后可接管且 generation 重置", async () => {
  await withState((dir) => {
    const writer1 = makeWriter(dir);
    writer1.init();
    const writer2 = makeWriter(dir);
    assert.throws(
      () => writer2.init(),
      (error) => error instanceof LockError && error.code === "lock_held",
    );
    writer1.close();
    writer2.init();
    assert.equal(writer2.status().generation, 1);
    assert.equal(writer2.status().fencingToken, 1);
    writer2.close();
  });
});

test("lock: 陈旧锁按 generation+1 接管并记录 takeoverFrom", async () => {
  await withState((dir) => {
    const dirOfInstance = instanceDir(dir);
    mkdirSync(dirOfInstance, { recursive: true });
    const stale = {
      version: 1,
      instanceId: "default",
      pid: 999999,
      startedAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
      generation: 3,
      fencingToken: 3,
      token: "deadbeef",
    };
    writeFileSync(join(dirOfInstance, "writer.lock"), `${JSON.stringify(stale)}\n`);

    const writer = makeWriter(dir);
    writer.init();
    assert.equal(writer.status().generation, 4);
    assert.equal(writer.status().fencingToken, 4);
    const taken = JSON.parse(readFileSync(join(dirOfInstance, "writer.lock"), "utf8"));
    assert.equal(taken.pid, process.pid);
    assert.equal(taken.generation, 4);
    assert.equal(taken.takeoverFrom.pid, 999999);
    writer.close();
  });
});

test("lock: 损坏 lock 不能证明持有者已消失 → lock_corrupt", async () => {
  await withState((dir) => {
    const dirOfInstance = instanceDir(dir);
    mkdirSync(dirOfInstance, { recursive: true });
    writeFileSync(join(dirOfInstance, "writer.lock"), "not-json\n");
    assert.throws(
      () => makeWriter(dir).init(),
      (error) => error instanceof LockError && error.code === "lock_corrupt",
    );
  });
});

test("validate: 路径/id 白名单拒绝穿越、绝对路径与系统保留名", async () => {
  await withState((dir) => {
    const writer = makeWriter(dir);
    writer.init();
    const attempts = [
      { campaignId: "../evil" },
      { campaignId: "con" },
      { campaignId: "a/b" },
      { campaignId: "trailing." },
      { campaignId: "c1", objects: [{ kind: "revision", executionRevision: "bad", content: {} }] },
      { campaignId: "c1", objects: [{ kind: "blob", content: "x", path: "/etc/passwd" }] },
      { campaignId: "c1", objects: [{ kind: "blob", content: "x", path: "../escape.json" }] },
      { campaignId: "c1", objects: [{ kind: "blob", content: "x", path: "a/../../b.json" }] },
    ];
    for (const input of attempts) {
      assert.throws(
        () => writer.commit(input),
        (error) => error instanceof CommitError && ["invalid_id", "invalid_path"].includes(error.code),
      );
    }
    assert.equal(ledgerLines(dir).length, 0);
    assert.equal(existsSync(join(dir, "escape.json")), false);
    writer.close();
  });
});

test("validate: 调用方声明的 hash 与内容不符 → hash_mismatch 且不落盘", async () => {
  await withState((dir) => {
    const writer = makeWriter(dir);
    writer.init();
    assert.throws(
      () => writer.commit({
        campaignId: "c1",
        objects: [{ kind: "revision", executionRevision: "er_abc", content: { n: 1 }, hash: sha256("other") }],
      }),
      (error) => error instanceof CommitError && error.code === "hash_mismatch",
    );
    assert.equal(ledgerLines(dir).length, 0);
    writer.close();
  });
});

test("validate: 不可变 revision 已存在且内容不同 → object_conflict，绝不覆盖", async () => {
  await withState((dir) => {
    const writer = makeWriter(dir);
    writer.init();
    const path = join(instanceDir(dir), "campaigns", "c1", "revisions", "er_abc.json");
    mkdirSync(join(instanceDir(dir), "campaigns", "c1", "revisions"), { recursive: true });
    writeFileSync(path, "{\"existing\":true}\n");
    assert.throws(
      () => writer.commit({ campaignId: "c1", objects: [revisionSpec({ existing: false })] }),
      (error) => error instanceof CommitError && error.code === "object_conflict" && error.step === 2,
    );
    assert.equal(readFileSync(path, "utf8"), "{\"existing\":true}\n");
    assert.equal(ledgerLines(dir).length, 0);
    writer.close();
  });
});

test("step2 故障：写不可变对象失败 → 不 append ledger，可重试", async () => {
  await withState((dir) => {
    const io = {
      writeFileSync(path, ...rest) {
        if (String(path).includes(`${join("campaigns", "c1", "revisions")}`)) {
          throw Object.assign(new Error("injected revision write failure"), { code: "EIO" });
        }
        return writeFileSync(path, ...rest);
      },
    };
    const writer = makeWriter(dir, { io });
    writer.init();
    assert.throws(
      () => writer.commit({ campaignId: "c1", objects: [revisionSpec({ n: 1 })] }),
      (error) => error instanceof CommitError && error.code === "object_write_failed" && error.step === 2,
    );
    assert.equal(existsSync(ledgerPath(dir)), false);
    writer.close();

    const retry = makeWriter(dir);
    retry.init();
    const result = retry.commit({ campaignId: "c1", objects: [revisionSpec({ n: 1 })] });
    assert.equal(result.committed, true);
    assert.equal(ledgerLines(dir).length, 1);
    retry.close();
  });
});

test("step3 故障：append ledger 失败 → 回滚到提交前长度，重试成功", async () => {
  await withState((dir) => {
    const io = {
      appendFileSync() {
        throw Object.assign(new Error("injected append failure"), { code: "EIO" });
      },
    };
    const writer = makeWriter(dir, { io });
    writer.init();
    assert.throws(
      () => writer.commit({ campaignId: "c1", objects: [revisionSpec({ n: 1 })] }),
      (error) => error instanceof CommitError && error.code === "ledger_append_failed" && error.step === 3,
    );
    assert.equal(statSync(ledgerPath(dir)).size, 0);
    writer.close();

    const retry = makeWriter(dir);
    retry.init();
    const result = retry.commit({ campaignId: "c1", objects: [revisionSpec({ n: 1 })] });
    assert.equal(result.seq, 1);
    assert.equal(ledgerLines(dir).length, 1);
    retry.close();
  });
});

test("step3 故障：append 写入多余字节 → 大小校验失败并截断", async () => {
  await withState((dir) => {
    const io = {
      appendFileSync(path, data, options) {
        return appendFileSync(path, `${data}xx`, options);
      },
    };
    const writer = makeWriter(dir, { io });
    writer.init();
    assert.throws(
      () => writer.commit({ campaignId: "c1", objects: [revisionSpec({ n: 1 })] }),
      (error) => error instanceof CommitError && error.code === "ledger_append_failed" && error.truncated === true,
    );
    assert.equal(statSync(ledgerPath(dir)).size, 0);
    writer.close();
  });
});

test("step4 故障：state 投影写失败时 ledger 已提交，重启从 ledger 重建索引", async () => {
  await withState((dir) => {
    let armed = false;
    const io = {
      renameSync(source, destination) {
        if (armed && String(destination).endsWith("state.json")) {
          throw Object.assign(new Error("injected state rename failure"), { code: "EIO" });
        }
        return renameSync(source, destination);
      },
    };
    const writer = makeWriter(dir, { io });
    writer.init();
    armed = true;
    let failure = null;
    try {
      writer.commit({
        campaignId: "c1",
        objects: [revisionSpec({ n: 1 })],
        projection: projectionOf("c1"),
      });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof CommitError);
    assert.equal(failure.code, "projection_failed");
    assert.equal(failure.step, 4);
    assert.equal(failure.ledgerCommitted, true);
    assert.equal(ledgerLines(dir).length, 1);
    assert.equal(writer.status().projectionDirty, true);
    // campaign 投影在 state 之前写入，已经落盘；state 仍是旧索引。
    assert.ok(writer.getCampaign("c1"));
    assert.equal(readState(dir).seq, 0);
    writer.close();

    const recovered = makeWriter(dir);
    recovered.init();
    assert.equal(recovered.head(), failure.head);
    assert.equal(recovered.status().seq, 1);
    assert.equal(recovered.status().projectionDirty, false);
    assert.equal(recovered.listCampaigns().length, 1);
    assert.ok(recovered.getCampaign("c1"));
    assert.equal(readState(dir).head, failure.head);
    recovered.close();
  });
});

test("quarantine: 坏链只读拒绝写入、marker 不 append 坏链，修复后归档 marker", async () => {
  await withState((dir) => {
    const writer = makeWriter(dir);
    writer.init();
    writer.commit({ campaignId: "c1", objects: [revisionSpec({ n: 1 })] });
    writer.close();

    const path = ledgerPath(dir);
    const original = readFileSync(path, "utf8");
    const entry = JSON.parse(original.trim());
    entry.payload.tampered = true;
    writeFileSync(path, `${JSON.stringify(entry)}\n`);
    const tampered = readFileSync(path, "utf8");

    const blocked = makeWriter(dir);
    blocked.init();
    const status = blocked.status();
    assert.equal(status.readOnly, true);
    assert.equal(status.quarantine.code, "ledger_chain_invalid");
    const markerPath = join(instanceDir(dir), "quarantine.json");
    assert.equal(existsSync(markerPath), true);
    const marker = JSON.parse(readFileSync(markerPath, "utf8"));
    assert.equal(marker.code, "ledger_chain_invalid");
    assert.throws(
      () => blocked.commit({ campaignId: "c1" }),
      (error) => error instanceof QuarantineError && error.code === "quarantined",
    );
    assert.equal(readFileSync(path, "utf8"), tampered);
    blocked.close();

    writeFileSync(path, original);
    const recovered = makeWriter(dir);
    recovered.init();
    assert.equal(recovered.status().readOnly, false);
    assert.equal(existsSync(markerPath), false);
    assert.ok(readdirSync(instanceDir(dir)).some((name) => name.startsWith("quarantine.resolved-")));
    recovered.close();
  });
});

test("quarantine: ledger 引用的 revision 缺失 → missing_object，恢复后解除", async () => {
  await withState((dir) => {
    const writer = makeWriter(dir);
    writer.init();
    writer.commit({ campaignId: "c1", objects: [revisionSpec({ n: 1 })] });
    const revisionPath = join(instanceDir(dir), "campaigns", "c1", "revisions", "er_abc.json");
    const revisionText = readFileSync(revisionPath, "utf8");
    writer.close();
    rmSync(revisionPath);

    const blocked = makeWriter(dir);
    blocked.init();
    assert.equal(blocked.status().readOnly, true);
    assert.equal(blocked.status().quarantine.code, "missing_object");
    assert.throws(
      () => blocked.rebuildProjections(),
      (error) => error instanceof QuarantineError,
    );
    blocked.close();

    mkdirSync(join(instanceDir(dir), "campaigns", "c1", "revisions"), { recursive: true });
    writeFileSync(revisionPath, revisionText);
    const recovered = makeWriter(dir);
    recovered.init();
    assert.equal(recovered.status().readOnly, false);
    recovered.close();
  });
});

test("recover: 半截 ledger 尾自动截断，后续提交序号连续", async () => {
  await withState((dir) => {
    const writer = makeWriter(dir);
    writer.init();
    writer.commit({ campaignId: "c1", objects: [revisionSpec({ n: 1 })] });
    writer.close();
    const before = statSync(ledgerPath(dir)).size;
    appendFileSync(ledgerPath(dir), "{\"seq\":2");

    const recovered = makeWriter(dir);
    recovered.init();
    assert.equal(recovered.status().recovered.partialTail, true);
    assert.equal(recovered.listEntries().length, 1);
    assert.equal(statSync(ledgerPath(dir)).size, before);

    const result = recovered.commit({ campaignId: "c1", objects: [revisionSpec({ n: 2 }, "er_two")] });
    assert.equal(result.seq, 2);
    assert.equal(ledgerLines(dir).length, 2);
    recovered.close();
  });
});

test("recover: state.json 索引过期时按 ledger 校正 head/seq 与 campaign 摘要", async () => {
  await withState((dir) => {
    const writer = makeWriter(dir);
    writer.init();
    const result = writer.commit({
      campaignId: "c1",
      objects: [revisionSpec({ n: 1 })],
      projection: projectionOf("c1"),
    });
    writer.close();

    writeFileSync(statePath(dir), JSON.stringify({ version: 3, instanceId: "default", campaigns: {}, updatedAt: null, head: "deadbeef", seq: 0 }, null, 2));

    const recovered = makeWriter(dir);
    recovered.init();
    assert.equal(recovered.head(), result.head);
    assert.equal(recovered.status().seq, 1);
    const state = readState(dir);
    assert.equal(state.head, result.head);
    assert.equal(state.seq, 1);
    assert.equal(state.campaigns.c1.id, "c1");
    assert.equal(recovered.listCampaigns().length, 1);
    recovered.close();
  });
});

test("commit: 纯 ledger 事件也会推进 state.json 的 head/seq", async () => {
  await withState((dir) => {
    const writer = makeWriter(dir);
    writer.init();
    const result = writer.commit({ campaignId: "c1", kind: "delivery.sent", payload: { delivered: true } });
    assert.equal(result.seq, 1);
    assert.equal(result.objects.length, 0);
    assert.equal(result.projection, null);
    const state = readState(dir);
    assert.equal(state.head, result.head);
    assert.equal(state.seq, 1);
    assert.deepEqual(state.campaigns, {});
    assert.equal(writer.verify().ok, true);
    writer.close();
  });
});

test("commit: 只写 campaign 投影（无不可变对象）也生成 ledger 与 state", async () => {
  await withState((dir) => {
    const writer = makeWriter(dir);
    writer.init();
    const result = writer.commit({ campaignId: "c1", projection: projectionOf("c1", "blocked") });
    assert.equal(result.objects.length, 0);
    assert.equal(result.projection.campaignPath, "campaigns/c1.json");
    assert.equal(writer.getCampaign("c1").status, "blocked");
    const entry = ledgerLines(dir)[0];
    assert.deepEqual(entry.payload.objects, []);
    assert.equal(entry.payload.projection.campaignId, "c1");
    assert.equal(readState(dir).campaigns.c1.status, "blocked");
    writer.close();
  });
});

test("callbacks: onCommitted 收到结果，监听器抛错不影响已提交事务", async () => {
  await withState((dir) => {
    const seen = [];
    const writer = makeWriter(dir);
    writer.onCommitted((result) => seen.push(result.seq));
    writer.onCommitted(() => {
      throw new Error("listener boom");
    });
    writer.init();
    const result = writer.commit({ campaignId: "c1" });
    assert.deepEqual(seen, [result.seq]);
    assert.equal(ledgerLines(dir).length, 1);
    writer.close();
  });
});

test("verify: 全量复核链与对象引用，删除对象后报告 missing", async () => {
  await withState((dir) => {
    const writer = makeWriter(dir);
    writer.init();
    writer.commit({ campaignId: "c1", objects: [revisionSpec({ n: 1 })] });
    const report = writer.verify();
    assert.equal(report.ok, true);
    assert.equal(report.objects.checked, 1);
    assert.equal(report.chain.length, 1);
    rmSync(join(instanceDir(dir), "campaigns", "c1", "revisions", "er_abc.json"));
    const broken = writer.verify();
    assert.equal(broken.ok, false);
    assert.equal(broken.objects.failures[0].reason, "missing");
    writer.close();
  });
});

test("lifecycle: 未 init/已 close 拒绝提交；close 幂等且不删除他人锁", async () => {
  await withState((dir) => {
    const writer = makeWriter(dir);
    assert.throws(
      () => writer.commit({ campaignId: "c1" }),
      (error) => error instanceof CommitError && error.code === "writer_not_initialized",
    );
    writer.init();
    writer.close();
    assert.deepEqual(writer.close(), { released: false, reason: "already_closed", generation: 1 });
    assert.throws(
      () => writer.commit({ campaignId: "c1" }),
      (error) => error instanceof CommitError && error.code === "writer_closed",
    );
    const next = makeWriter(dir);
    next.init();
    assert.equal(writer.close().reason, "already_closed");
    assert.equal(existsSync(join(instanceDir(dir), "writer.lock")), true);
    next.close();
  });
});

test("isolation: 不同 instanceId 的账本/投影互不可见", async () => {
  await withState((dir) => {
    const a = makeWriter(dir, { instanceId: "a" });
    const b = makeWriter(dir, { instanceId: "b" });
    a.init();
    b.init();
    a.commit({ campaignId: "c1", projection: projectionOf("c1") });
    b.commit({ campaignId: "c2", projection: projectionOf("c2") });
    assert.equal(ledgerLines(dir, "a").length, 1);
    assert.equal(ledgerLines(dir, "b").length, 1);
    assert.ok(a.getCampaign("c1"));
    assert.equal(a.getCampaign("c2"), null);
    assert.ok(b.getCampaign("c2"));
    assert.equal(b.getCampaign("c1"), null);
    a.close();
    b.close();
  });
});

test("validate: payload 保留字段与重复对象路径被拒绝", async () => {
  await withState((dir) => {
    const writer = makeWriter(dir);
    writer.init();
    assert.throws(
      () => writer.commit({ campaignId: "c1", payload: { objects: [] } }),
      (error) => error instanceof CommitError && error.code === "invalid_payload",
    );
    assert.throws(
      () => writer.commit({ campaignId: "c1", objects: [revisionSpec({ n: 1 }), revisionSpec({ n: 2 })] }),
      (error) => error instanceof CommitError && error.code === "duplicate_object",
    );
    writer.close();
  });
});

test("unit: assertSafeId / assertRevisionId / assertSafeRelativePath 边界", () => {
  assert.equal(assertSafeId("campaign_1"), "campaign_1");
  assert.equal(assertSafeId("a.b-c_d"), "a.b-c_d");
  assert.equal(assertRevisionId("er_0123456789abcdef"), "er_0123456789abcdef");
  assert.equal(assertSafeRelativePath("campaigns/c1/revisions/er_abc.json"), "campaigns/c1/revisions/er_abc.json");

  for (const bad of ["", ".", "..", "a/b", "a\\b", "con", "con.txt", "lpt9", "a.", "a ", "a\u0000b"]) {
    assert.throws(() => assertSafeId(bad), (error) => error instanceof CommitError && error.code === "invalid_id");
  }
  for (const bad of ["er_", "_abc", "ER_abc", "9er_abc"]) {
    assert.throws(() => assertRevisionId(bad), (error) => error instanceof CommitError && error.code === "invalid_id");
  }
  for (const bad of ["", "/etc/passwd", "../x", "a/../b", "a//b", "a\\b", "C:/x", "~/x", "./a", "a/"]) {
    assert.throws(() => assertSafeRelativePath(bad), (error) => error instanceof CommitError && error.code === "invalid_path");
  }
});

// ------------------------------------------------------------------ campaign tombstones

test("tombstone: 缺失墓碑文件时原行为不变（索引/读取/刷新/重建/提交）", async () => {
  await withState((dir) => {
    const setup = makeWriter(dir);
    setup.init();
    commitWithProjection(setup, "c1");
    setup.close();
    assert.equal(existsSync(tombstonesPath(dir)), false, "默认不创建墓碑文件");

    const writer = makeWriter(dir);
    writer.init();
    const status = writer.status();
    assert.equal(status.campaignTombstones.exists, false);
    assert.equal(status.campaignTombstones.loaded, true);
    assert.equal(status.campaignTombstones.count, 0);
    assert.equal(status.campaignTombstones.planDigest, null);
    assert.deepEqual(writer.listCampaigns().map((row) => row.id), ["c1"]);
    assert.equal(writer.getCampaign("c1").id, "c1");
    assert.equal(Object.prototype.hasOwnProperty.call(readState(dir).campaigns, "c1"), true);

    const refreshed = writer.refreshIndex();
    assert.equal(refreshed.scanned, 1);
    assert.deepEqual(refreshed.missingSnapshots, []);
    const rebuilt = writer.rebuildProjections({ force: true });
    assert.equal(rebuilt.campaigns, 1);
    assert.equal(rebuilt.fromLedger, 1);
    assert.equal(rebuilt.fromSnapshots, 1);
    const committed = writer.commit({
      campaignId: "c1",
      objects: [revisionSpec({ n: 2 }, "er_two")],
      projection: projectionOf("c1"),
    });
    assert.equal(committed.committed, true);
    writer.close();
  });
});

test("tombstone: 精确过滤 ledger/snapshot/state；证据字节与相似 id 保留；重启不复活", async () => {
  await withState((dir) => {
    const setup = makeWriter(dir);
    setup.init();
    const campaignIds = ["c1", "c1-keep", "c1.sub", "c10", "c2"];
    for (const id of campaignIds) {
      commitWithProjection(setup, id, id === "c1" ? { idempotencyKey: "req_c1" } : {});
    }
    setup.close();

    const ledgerBefore = fileSha256(ledgerPath(dir));
    const snapshotBefore = Object.fromEntries(campaignIds.map((id) => [id, fileSha256(campaignSnapshotPath(dir, id))]));
    const stateBefore = readState(dir);
    writeTombstones(dir, ["c1"]);
    const tombstoneBefore = fileSha256(tombstonesPath(dir));

    const writer = makeWriter(dir);
    writer.init();

    const status = writer.status();
    assert.equal(status.campaignTombstones.file, tombstonesPath(dir));
    assert.equal(status.campaignTombstones.exists, true);
    assert.equal(status.campaignTombstones.loaded, true);
    assert.equal(status.campaignTombstones.count, 1);
    assert.equal(status.campaignTombstones.planDigest, TOMBSTONE_DIGEST);
    assert.equal(status.campaignTombstones.updatedAt, FIXED);

    const stateAfter = readState(dir);
    assert.equal(Object.prototype.hasOwnProperty.call(stateAfter.campaigns, "c1"), false, "state 移除墓碑项");
    assert.deepEqual(Object.keys(stateAfter.campaigns).sort(), ["c1-keep", "c1.sub", "c10", "c2"]);
    assert.equal(stateAfter.head, stateBefore.head, "head 仍以账本为准");
    assert.equal(stateAfter.seq, stateBefore.seq, "seq 仍以账本为准");
    assert.equal(stateAfter.seq, ledgerLines(dir).length);

    assert.equal(writer.getCampaign("c1"), null);
    for (const id of ["c1-keep", "c1.sub", "c10", "c2"]) {
      const campaign = writer.getCampaign(id);
      assert.equal(campaign.id, id);
      assert.equal(campaign.workspaceId, "ws-shared", "同 workspace 的其它 campaign 不受影响");
    }
    assert.deepEqual(
      writer.listCampaigns().map((row) => row.id).sort(),
      ["c1-keep", "c1.sub", "c10", "c2"],
    );
    assert.equal(writer.status().index.campaigns, 4);

    const refreshed = writer.refreshIndex();
    assert.equal(refreshed.campaigns, 4);
    assert.equal(refreshed.scanned, 4, "墓碑快照不扫描、不计入 scanned");
    assert.deepEqual(refreshed.missingSnapshots, []);
    assert.equal(Object.prototype.hasOwnProperty.call(readState(dir).campaigns, "c1"), false);

    const rebuiltForce = writer.rebuildProjections({ force: true });
    assert.equal(rebuiltForce.campaigns, 4);
    assert.equal(rebuiltForce.fromLedger, 4, "墓碑 ledger projection 不计数");
    assert.equal(rebuiltForce.fromSnapshots, 4, "墓碑快照不计数");
    assert.deepEqual(rebuiltForce.missingCampaigns, []);
    assert.equal(Object.prototype.hasOwnProperty.call(readState(dir).campaigns, "c1"), false);

    const rebuiltMerge = writer.rebuildProjections({ force: false });
    assert.equal(rebuiltMerge.campaigns, 4);
    assert.equal(rebuiltMerge.fromLedger, 4);
    assert.equal(rebuiltMerge.fromSnapshots, 4);
    assert.equal(Object.prototype.hasOwnProperty.call(readState(dir).campaigns, "c1"), false);
    assert.equal(writer.getCampaign("c1"), null);

    // 账本、快照、墓碑文件字节不变（证据与墓碑只读）。
    assert.equal(fileSha256(ledgerPath(dir)), ledgerBefore);
    for (const id of campaignIds) {
      assert.equal(existsSync(campaignSnapshotPath(dir, id)), true, `${id} 快照不得删除`);
      assert.equal(fileSha256(campaignSnapshotPath(dir, id)), snapshotBefore[id], `${id} 快照字节不变`);
    }
    assert.equal(fileSha256(tombstonesPath(dir)), tombstoneBefore, "墓碑文件字节不变");
    assert.equal(writer.listEntries("c1").length, 1, "listEntries 保留审计能力");
    assert.deepEqual(writer.getRevision("c1", "er_one"), { campaign: "c1" }, "不可变对象仍可审计读取");
    assert.equal(writer.verify().ok, true);
    writer.close();

    // 多次重启不复活。
    for (let round = 0; round < 2; round += 1) {
      const restarted = makeWriter(dir);
      restarted.init();
      assert.equal(restarted.getCampaign("c1"), null, `第 ${round + 1} 次重启不复活`);
      assert.deepEqual(
        restarted.listCampaigns().map((row) => row.id).sort(),
        ["c1-keep", "c1.sub", "c10", "c2"],
      );
      assert.equal(Object.prototype.hasOwnProperty.call(readState(dir).campaigns, "c1"), false);
      restarted.refreshIndex();
      assert.equal(Object.prototype.hasOwnProperty.call(readState(dir).campaigns, "c1"), false);
      restarted.close();
    }
  });
});

test("tombstone: commit/prepareCommit 拒绝墓碑 id（含幂等重放）且零写入；非墓碑正常", async () => {
  await withState((dir) => {
    const setup = makeWriter(dir);
    setup.init();
    commitWithProjection(setup, "c1", { idempotencyKey: "req_1" });
    const c2 = commitWithProjection(setup, "c2");
    setup.close();

    writeTombstones(dir, ["c1"]);
    const instDir = instanceDir(dir);
    const writer = makeWriter(dir);
    writer.init();
    const fingerprint = treeFingerprint(instDir);
    const ledgerBefore = ledgerLines(dir).length;

    const assertTombstoned = (fn) => assert.throws(fn, (error) => {
      assert.ok(error instanceof CommitError);
      assert.equal(error.code, "campaign_tombstoned");
      assert.equal(error.field, "campaignId");
      assert.ok(String(error.message).includes("c1"));
      return true;
    });

    assertTombstoned(() => writer.commit({
      campaignId: "c1",
      objects: [revisionSpec({ n: 2 }, "er_two")],
      projection: projectionOf("c1"),
    }));
    assert.deepEqual(treeFingerprint(instDir), fingerprint, "拒绝发生在任何写入之前");
    assertTombstoned(() => writer.commit({ campaignId: "c1", idempotencyKey: "req_1" }));
    assert.deepEqual(treeFingerprint(instDir), fingerprint, "幂等重放也不得放行");
    assertTombstoned(() => writer.prepareCommit({
      campaignId: "c1",
      objects: [revisionSpec({ n: 3 }, "er_three")],
    }));
    assert.equal(ledgerLines(dir).length, ledgerBefore);
    assert.equal(writer.head(), c2.head);
    assert.equal(writer.getCampaign("c1"), null);
    assert.equal(existsSync(join(instDir, "campaigns", "c1", "revisions", "er_two.json")), false);

    const committed = writer.commit({
      campaignId: "c2",
      objects: [revisionSpec({ n: 2 }, "er_two")],
      projection: projectionOf("c2"),
    });
    assert.equal(committed.committed, true);
    assert.equal(committed.seq, ledgerBefore + 1);
    assert.equal(writer.getCampaign("c2").id, "c2");
    assert.deepEqual(writer.listCampaigns().map((row) => row.id), ["c2"]);
    assert.equal(ledgerLines(dir).length, ledgerBefore + 1);
    writer.close();
  });
});

test("tombstone: 非法/不可读墓碑文件 init fail-closed（无锁、state/ledger/墓碑不变）", async () => {
  await withState((dir) => {
    const setup = makeWriter(dir);
    setup.init();
    commitWithProjection(setup, "c1");
    commitWithProjection(setup, "c2");
    setup.close();

    const instDir = instanceDir(dir);
    const path = tombstonesPath(dir);
    const valid = serializeCampaignTombstones(tombstoneDoc(["c1"]));
    const base = tombstoneDoc(["c1"]);
    const variants = [
      ["坏 JSON", "{not json"],
      ["缺顶层键", JSON.stringify({ ...base, campaignIds: undefined })],
      ["多余顶层键", JSON.stringify({ ...base, extra: true })],
      ["错误 version", JSON.stringify({ ...base, version: 2 })],
      ["错误 kind", JSON.stringify({ ...base, kind: "other" })],
      ["instanceId 不匹配", serializeCampaignTombstones(tombstoneDoc(["c1"], { instanceId: "other" }))],
      ["planDigest 非法", JSON.stringify({ ...base, planDigest: "abc" })],
      ["updatedAt 非法", JSON.stringify({ ...base, updatedAt: "not-a-time" })],
      ["campaignIds 非数组", JSON.stringify({ ...base, campaignIds: "c1" })],
      ["campaignIds 重复", JSON.stringify({ ...base, campaignIds: ["c1", "c1"] })],
      ["campaignIds 未排序", JSON.stringify({ ...base, campaignIds: ["c2", "c1"] })],
      ["不安全 campaign id", JSON.stringify({ ...base, campaignIds: ["../x"] })],
      ["通配符 campaign id", JSON.stringify({ ...base, campaignIds: ["c1*"] })],
    ];
    for (const [label, raw] of variants) {
      writeFileSync(path, raw, "utf8");
      const fingerprint = treeFingerprint(instDir);
      const ledgerHash = fileSha256(ledgerPath(dir));
      const stateHash = fileSha256(statePath(dir));
      const writer = makeWriter(dir);
      assert.throws(() => writer.init(), (error) => {
        assert.ok(error instanceof CommitError, `${label}: expected CommitError, got ${error?.name}`);
        assert.ok(
          ["campaign_tombstones_invalid", "campaign_tombstones_unreadable"].includes(error.code),
          `${label}: code=${error.code}`,
        );
        assert.ok(String(error.message).includes(path), `${label}: message 必须带文件路径`);
        return true;
      }, label);
      assert.equal(writer.initialized, false, `${label}: init 不得成功`);
      assert.equal(existsSync(join(instDir, "writer.lock")), false, `${label}: 不得留下锁`);
      assert.equal(fileSha256(ledgerPath(dir)), ledgerHash, `${label}: ledger 不变`);
      assert.equal(fileSha256(statePath(dir)), stateHash, `${label}: state 不变`);
      assert.deepEqual(treeFingerprint(instDir), fingerprint, `${label}: 失败路径不得产生任何写入`);
      assert.equal(readFileSync(path, "utf8"), raw, `${label}: 墓碑文件不得被改写或删除`);
    }

    // 存在但不可读（io 注入 EACCES）：同样 fail-closed，发生在抢锁/账本/state 之前。
    writeFileSync(path, valid, "utf8");
    const unreadableFingerprint = treeFingerprint(instDir);
    const unreadable = makeWriter(dir, {
      io: {
        readFileSync(target, ...rest) {
          if (String(target) === path) throw Object.assign(new Error("injected EACCES"), { code: "EACCES" });
          return readFileSync(target, ...rest);
        },
      },
    });
    assert.throws(() => unreadable.init(), (error) => error instanceof CommitError
      && error.code === "campaign_tombstones_unreadable"
      && String(error.message).includes(path));
    assert.equal(existsSync(join(instDir, "writer.lock")), false);
    assert.deepEqual(treeFingerprint(instDir), unreadableFingerprint);
    assert.equal(readFileSync(path, "utf8"), valid);

    // 合法墓碑恢复可启动；墓碑项被过滤，c2 正常。
    const recovered = makeWriter(dir);
    recovered.init();
    assert.equal(recovered.getCampaign("c1"), null);
    assert.equal(recovered.getCampaign("c2").id, "c2");
    recovered.close();

    // 仅测试手工删除墓碑文件：缺失=空清单，原行为恢复（runtime 不会自动删除/修复）。
    rmSync(path);
    const missing = makeWriter(dir);
    missing.init();
    assert.ok(missing.getCampaign("c1"));
    assert.deepEqual(missing.listCampaigns().map((row) => row.id).sort(), ["c1", "c2"]);
    missing.close();
  });
});

test("tombstone: 只读 quarantine 分支同样过滤（不写盘）", async () => {
  await withState((dir) => {
    const setup = makeWriter(dir);
    setup.init();
    commitWithProjection(setup, "c1");
    commitWithProjection(setup, "c2");
    setup.close();
    writeTombstones(dir, ["c1"]);
    const tampered = tamperLedgerChain(dir);
    const stateBefore = fileSha256(statePath(dir));
    const tombstoneBefore = fileSha256(tombstonesPath(dir));

    const writer = makeWriter(dir);
    writer.init();
    const status = writer.status();
    assert.equal(status.readOnly, true);
    assert.equal(status.quarantine.code, "ledger_chain_invalid");
    assert.equal(status.campaignTombstones.count, 1);
    assert.equal(status.index.campaigns, 1, "只读内存索引同样不含墓碑项");
    assert.deepEqual(status.index.missingSnapshots, []);
    assert.deepEqual(writer.listCampaigns().map((row) => row.id), ["c2"]);
    assert.equal(writer.getCampaign("c1"), null);
    assert.equal(writer.getCampaign("c2").id, "c2");
    assert.throws(() => writer.rebuildProjections(), (error) => error instanceof QuarantineError);
    assert.equal(fileSha256(ledgerPath(dir)), sha256(tampered), "ledger 不被改写");
    assert.equal(fileSha256(statePath(dir)), stateBefore, "只读分支不写 state");
    assert.equal(fileSha256(tombstonesPath(dir)), tombstoneBefore, "墓碑文件不被改写");
    writer.close();
  });
});

test("tombstone: missingSnapshots 不报告墓碑 id（可写与只读分支）", async () => {
  // 可写分支：快照全缺时只报非墓碑 id。
  await withState((dir) => {
    const setup = makeWriter(dir);
    setup.init();
    commitWithProjection(setup, "c1");
    commitWithProjection(setup, "c2");
    setup.close();
    rmSync(campaignSnapshotPath(dir, "c1"));
    rmSync(campaignSnapshotPath(dir, "c2"));
    writeTombstones(dir, ["c1"]);

    const writer = makeWriter(dir);
    writer.init();
    assert.deepEqual(writer.status().index.missingSnapshots, ["c2"]);
    assert.deepEqual(writer.listCampaigns().map((row) => row.id), ["c2"]);
    assert.equal(writer.getCampaign("c1"), null);
    writer.close();
  });

  // 只读分支：state 仍含墓碑 id 时，refreshIndex 丢弃 previous 条目且不报 missingSnapshots。
  await withState((dir) => {
    const setup = makeWriter(dir);
    setup.init();
    commitWithProjection(setup, "c1");
    commitWithProjection(setup, "c2");
    setup.close();
    rmSync(campaignSnapshotPath(dir, "c1"));
    rmSync(campaignSnapshotPath(dir, "c2"));
    writeTombstones(dir, ["c1"]);
    tamperLedgerChain(dir);

    const writer = makeWriter(dir);
    writer.init();
    assert.equal(writer.status().readOnly, true);
    assert.deepEqual(writer.status().index.missingSnapshots, ["c2"]);
    assert.equal(writer.status().index.campaigns, 1);
    assert.equal(writer.getCampaign("c1"), null);
    writer.close();
  });
});
