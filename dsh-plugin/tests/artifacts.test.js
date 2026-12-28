import assert from "node:assert/strict";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import test from "node:test";
import {
  ARTIFACT_STATUSES,
  ArtifactError,
  ENVELOPE_STATUSES,
  RESULT_ENVELOPE_VERSION,
  artifactStatus,
  checkArtifactPath,
  envelopeDigest,
  isSha256Hex,
  normalizeArtifact,
  normalizeArtifactPath,
  normalizeEnvelope,
  publicEnvelope,
  validateEnvelope,
  verifyArtifactHash,
} from "../lib/artifacts.js";
import { canonicalJson } from "../lib/ledger.js";
import { makeWorkspace } from "./helpers/workspace.mjs";

const HEX_A = "a".repeat(64);
const HEX_B = "b".repeat(64);

function readFixture(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
}

function validEnvelope() {
  return readFixture("result-envelope.valid.json");
}

const EXPECTED = Object.freeze({
  campaignId: "c_fixture0001",
  nodeId: "u1",
  attemptId: "a0001",
  executionRevision: "er_0123456789abcdef",
});

/** 断言抛出的是 422 ArtifactError，并核对 code/field。 */
function throwsArtifact(fn, { code, field } = {}) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof ArtifactError, `期望 ArtifactError，实际 ${error}`);
    assert.equal(error.name, "ArtifactError");
    assert.equal(error.status, 422);
    if (code) assert.equal(error.code, code, `期望 code=${code}，实际 ${error.code}`);
    if (field) assert.equal(error.field, field);
    assert.ok(error.message.length > 0);
    return true;
  });
}

// ---------------------------------------------------------------------------
// 常量与基础
// ---------------------------------------------------------------------------

test("契约常量冻结且与 fixture 版本一致", () => {
  assert.equal(RESULT_ENVELOPE_VERSION, 1);
  assert.deepEqual([...ENVELOPE_STATUSES], ["completed", "failed", "blocked", "awaiting-human"]);
  assert.deepEqual([...ARTIFACT_STATUSES], ["available", "changed", "missing", "contentExpired"]);
  assert.equal(Object.isFrozen(ENVELOPE_STATUSES), true);
  assert.equal(Object.isFrozen(ARTIFACT_STATUSES), true);
  assert.equal(isSha256Hex(HEX_A), true);
  assert.equal(isSha256Hex("A".repeat(64)), false);
  assert.equal(isSha256Hex("a".repeat(63)), false);
  assert.equal(isSha256Hex(null), false);
});

// ---------------------------------------------------------------------------
// normalizeEnvelope
// ---------------------------------------------------------------------------

test("合法 fixture：归一通过、字段齐全、可重复归一（幂等）且不改写输入", () => {
  const input = validEnvelope();
  input.extraAuditTag = "keep-me"; // 未知字段必须保留
  const before = canonicalJson(input);

  const envelope = normalizeEnvelope(input, EXPECTED);
  assert.equal(envelope.schemaVersion, 1);
  assert.equal(envelope.campaignId, "c_fixture0001");
  assert.equal(envelope.nodeId, "u1");
  assert.equal(envelope.attemptId, "a0001");
  assert.equal(envelope.executionRevision, "er_0123456789abcdef");
  assert.equal(envelope.constraintRevision, "cr_0123456789abcdef");
  assert.equal(envelope.status, "completed");
  assert.equal(envelope.summary, "夹具：单元完成");
  assert.deepEqual(envelope.textBlob, {
    hash: "b3bc09a9871629d9a4de9ef216c900976b27a907b2ebc885ef8304bbeb81696c",
    bytes: 22,
  });
  assert.deepEqual(envelope.artifacts, [{
    artifactId: "af_0123456789ab",
    workspaceId: "ws-main",
    path: "docs/result.md",
    hash: "dd1d4299ac6bf0673b940bdfd9b438658561e03fa82fa87a237b39a843a163b0",
    bytes: 22,
  }]);
  assert.deepEqual(envelope.constraintChecks, [{
    constraintId: "ct_0123456789ab",
    ok: true,
    evidenceIds: ["af_0123456789ab"],
  }]);
  assert.deepEqual(envelope.addenda, [{
    constraintRevision: "cr_fedcba9876543210",
    operationIds: ["co_0123456789ab"],
    deliveryId: "dl_0123456789ab",
    acknowledged: true,
  }]);
  assert.equal(envelope.actualModel.family, "kimi");
  assert.equal(envelope.sessionId, "sess-fixture-u1");
  assert.equal(envelope.extraAuditTag, "keep-me");
  assert.deepEqual(normalizeEnvelope(envelope, EXPECTED), envelope);
  assert.equal(canonicalJson(input), before, "归一不得改写调用方对象");
});

test("expected 缺省/部分缺省时不比对未声明的字段", () => {
  const envelope = validEnvelope();
  assert.doesNotThrow(() => normalizeEnvelope(envelope));
  assert.doesNotThrow(() => normalizeEnvelope(envelope, {}));
  assert.doesNotThrow(() => normalizeEnvelope(envelope, { campaignId: "c_fixture0001" }));
  assert.doesNotThrow(() => normalizeEnvelope(envelope, { campaignId: null }));
});

test("缺 schemaVersion 与版本不符都拒绝（422）", () => {
  const missing = validEnvelope();
  delete missing.schemaVersion;
  throwsArtifact(() => normalizeEnvelope(missing), { code: "schema_version_missing", field: "schemaVersion" });

  for (const version of [2, "1", 1.5, null]) {
    const wrong = validEnvelope();
    wrong.schemaVersion = version;
    throwsArtifact(() => normalizeEnvelope(wrong), {
      code: "schema_version_unsupported",
      field: "schemaVersion",
    });
  }
});

test("campaignId/nodeId/attemptId/executionRevision 与 expected 不一致即拒绝", () => {
  for (const key of Object.keys(EXPECTED)) {
    const envelope = validEnvelope();
    envelope[key] = `mismatch_${key}`;
    throwsArtifact(() => normalizeEnvelope(envelope, EXPECTED), { code: "identity_mismatch", field: key });
  }
  // 只差 executionRevision 也必须拒绝：防止把结果记到别的 attempt 基线上。
  throwsArtifact(
    () => normalizeEnvelope(validEnvelope(), { executionRevision: "er_ffffffffffffffff" }),
    { code: "identity_mismatch", field: "executionRevision" },
  );
});

test("身份字段缺失/畸形 fail-closed", () => {
  for (const key of Object.keys(EXPECTED)) {
    const envelope = validEnvelope();
    envelope[key] = "";
    throwsArtifact(() => normalizeEnvelope(envelope), { code: "identity_missing", field: key });

    const malformed = validEnvelope();
    malformed[key] = key === "executionRevision" ? "not-a-revision" : "../escape";
    throwsArtifact(() => normalizeEnvelope(malformed), {
      code: key === "executionRevision" ? "invalid_revision" : "identity_invalid",
      field: key,
    });
  }
});

test("status 非法、summary 非字符串都被拒绝", () => {
  const badStatus = validEnvelope();
  badStatus.status = "bogus";
  throwsArtifact(() => normalizeEnvelope(badStatus), { code: "invalid_status", field: "status" });

  const badSummary = validEnvelope();
  badSummary.summary = 42;
  throwsArtifact(() => normalizeEnvelope(badSummary), { code: "invalid_summary", field: "summary" });
});

test("textBlob：hash 必须是 64 位小写 hex、bytes 必须非负整数", () => {
  const badHash = validEnvelope();
  badHash.textBlob.hash = "too-short";
  throwsArtifact(() => normalizeEnvelope(badHash), { code: "invalid_hash", field: "textBlob.hash" });

  const upperHash = validEnvelope();
  upperHash.textBlob.hash = HEX_A.toUpperCase();
  throwsArtifact(() => normalizeEnvelope(upperHash), { code: "invalid_hash", field: "textBlob.hash" });

  const badBytes = validEnvelope();
  badBytes.textBlob.bytes = -1;
  throwsArtifact(() => normalizeEnvelope(badBytes), { code: "invalid_bytes", field: "textBlob.bytes" });

  const floatBytes = validEnvelope();
  floatBytes.textBlob.bytes = 1.5;
  throwsArtifact(() => normalizeEnvelope(floatBytes), { code: "invalid_bytes", field: "textBlob.bytes" });

  // textBlob 可空；事件类结果可能没有原始文本
  const noBlob = validEnvelope();
  noBlob.textBlob = null;
  assert.equal(normalizeEnvelope(noBlob).textBlob, null);
});

test("artifact 条目的 hash 与 bytes 校验（含负向）", () => {
  const badHash = validEnvelope();
  badHash.artifacts[0].hash = "not-a-sha256";
  throwsArtifact(() => normalizeEnvelope(badHash), { code: "invalid_hash", field: "artifacts[0].hash" });

  const badBytes = validEnvelope();
  badBytes.artifacts[0].bytes = -5;
  throwsArtifact(() => normalizeEnvelope(badBytes), { code: "invalid_bytes", field: "artifacts[0].bytes" });

  const badId = validEnvelope();
  badId.artifacts[0].artifactId = "";
  throwsArtifact(() => normalizeEnvelope(badId), { code: "invalid_identifier", field: "artifacts[0].artifactId" });
});

test("artifacts 错误文案可执行：保留字段短语 + 可省略/[] + 五字段契约，旧 {type,ref,note} 仍被拒（W66）", () => {
  // 旧口径 {type,ref,note} 不是合法 artifact：仍拒，且错误说明怎么改。
  const legacy = validEnvelope();
  legacy.artifacts = [{ type: "file", ref: "docs/a.md", note: "旧口径" }];
  try {
    normalizeEnvelope(legacy);
    assert.fail("旧的 {type,ref,note} artifacts 必须继续被拒绝");
  } catch (error) {
    assert.ok(error instanceof ArtifactError);
    assert.equal(error.status, 422);
    assert.equal(error.code, "invalid_identifier");
    assert.equal(error.field, "artifacts[0].artifactId");
    assert.ok(
      error.message.startsWith("artifacts[0].artifactId 必须是 1-128 位字母数字/_.- 且以字母数字开头；"),
      `应保留原字段短语：${error.message}`,
    );
    assert.ok(error.message.includes("artifacts 可省略或 []"), "缺少可省略或 [] 的提示");
    assert.ok(error.message.includes("{artifactId,workspaceId,path,hash,bytes}"), "缺少五字段契约");
    assert.ok(error.message.includes("不要自造 {type,ref,note}"), "缺少防止自造 evidence 对象的提示");
  }

  // 非对象条目：保留 invalid_artifacts/field，文案追加同一契约提示。
  const nonObject = validEnvelope();
  nonObject.artifacts = ["docs/a.md"];
  try {
    normalizeEnvelope(nonObject);
    assert.fail("非对象 artifact 必须被拒绝");
  } catch (error) {
    assert.ok(error instanceof ArtifactError);
    assert.equal(error.code, "invalid_artifacts");
    assert.equal(error.field, "artifacts[0]");
    assert.ok(error.message.startsWith("artifacts[0] 必须是对象；"), `应保留原字段短语：${error.message}`);
    assert.ok(error.message.includes("artifacts 可省略或 []"));
    assert.ok(error.message.includes("{artifactId,workspaceId,path,hash,bytes}"));
  }

  // validateEnvelope 不抛：errors[] 里的每一项 artifacts 错误同样带契约提示，code/field 不变。
  const partial = validEnvelope();
  partial.artifacts = [{ artifactId: "af_custom00001" }];
  const result = validateEnvelope(partial);
  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].code, "invalid_workspace_id");
  assert.equal(result.errors[0].field, "artifacts[0].workspaceId");
  assert.ok(result.errors[0].message.startsWith("artifacts[0].workspaceId 必须是 1-128 位字母数字/_.- 且以字母数字开头；"));
  assert.ok(result.errors[0].message.includes("artifacts 可省略或 []"));

  // 规则未放松：真产物五字段仍通过；省略/[] 均归一为 []。
  assert.equal(normalizeEnvelope(validEnvelope()).artifacts.length, 1);
  const omitted = validEnvelope();
  delete omitted.artifacts;
  assert.deepEqual(normalizeEnvelope(omitted).artifacts, []);
  assert.deepEqual(normalizeEnvelope({ ...validEnvelope(), artifacts: [] }).artifacts, []);
});

test("artifact 路径逃逸矩阵：../、a/../../b、绝对路径、反斜杠、空段、控制字符", () => {
  const cases = [
    ["../escape.md", "path_escape"],
    ["a/../../b.md", "path_escape"],
    ["/etc/passwd", "path_absolute"],
    ["C:/windows/system32", "path_absolute"],
    ["..\\escape.md", "path_backslash"],
    ["docs//a.md", "path_empty_segment"],
    ["docs/a.md/", "path_empty_segment"],
    ["docs/\u0000a.md", "path_control"],
    ["~/a.md", "path_tilde"],
    ["", "path_empty"],
  ];
  for (const [path, code] of cases) {
    const envelope = validEnvelope();
    envelope.artifacts[0].path = path;
    throwsArtifact(() => normalizeEnvelope(envelope), { code, field: "artifacts[0].path" });
  }
  // 合法写法被归一：./docs/a.md → docs/a.md
  const dotted = validEnvelope();
  dotted.artifacts[0].path = "./docs/a.md";
  assert.equal(normalizeEnvelope(dotted).artifacts[0].path, "docs/a.md");
});

test("constraintChecks 必填结构：ok 必须布尔、evidenceIds 必须数组", () => {
  const badOk = validEnvelope();
  badOk.constraintChecks[0].ok = "yes";
  throwsArtifact(() => normalizeEnvelope(badOk), { code: "invalid_boolean", field: "constraintChecks[0].ok" });

  const badEvidence = validEnvelope();
  badEvidence.constraintChecks[0].evidenceIds = "nope";
  throwsArtifact(() => normalizeEnvelope(badEvidence), { code: "invalid_array", field: "constraintChecks[0].evidenceIds" });

  const missingId = validEnvelope();
  missingId.constraintChecks[0].constraintId = "";
  throwsArtifact(() => normalizeEnvelope(missingId), { code: "invalid_value", field: "constraintChecks[0].constraintId" });
});

test("addenda 必填结构：acknowledged 布尔、deliveryId 非空、revision 形状", () => {
  const badAck = validEnvelope();
  badAck.addenda[0].acknowledged = "no";
  throwsArtifact(() => normalizeEnvelope(badAck), { code: "invalid_boolean", field: "addenda[0].acknowledged" });

  const noDelivery = validEnvelope();
  delete noDelivery.addenda[0].deliveryId;
  throwsArtifact(() => normalizeEnvelope(noDelivery), { code: "invalid_value", field: "addenda[0].deliveryId" });

  const badRevision = validEnvelope();
  badRevision.addenda[0].constraintRevision = "";
  throwsArtifact(() => normalizeEnvelope(badRevision), { code: "invalid_revision", field: "addenda[0].constraintRevision" });
});

test("actualModel：可空；给对象时 provider/model 必填，family 可空", () => {
  const noModel = validEnvelope();
  noModel.actualModel = null;
  assert.equal(normalizeEnvelope(noModel).actualModel, null);

  const noFamily = validEnvelope();
  noFamily.actualModel.family = null;
  assert.deepEqual(normalizeEnvelope(noFamily).actualModel, { provider: "moonshot", model: "kimi-k3", family: null });

  const noProvider = validEnvelope();
  delete noProvider.actualModel.provider;
  throwsArtifact(() => normalizeEnvelope(noProvider), { code: "invalid_value", field: "actualModel.provider" });
});

test("时间戳：必须带时区且 endedAt 不得早于 startedAt", () => {
  const noZone = validEnvelope();
  noZone.startedAt = "2026-12-14T00:00:00";
  throwsArtifact(() => normalizeEnvelope(noZone), { code: "invalid_timestamp", field: "startedAt" });

  const reversed = validEnvelope();
  reversed.startedAt = "2026-12-14T00:00:10.000Z";
  reversed.endedAt = "2026-12-14T00:00:00.000Z";
  throwsArtifact(() => normalizeEnvelope(reversed), { code: "invalid_timestamp_order", field: "endedAt" });

  const missingEnd = validEnvelope();
  delete missingEnd.endedAt;
  throwsArtifact(() => normalizeEnvelope(missingEnd), { code: "invalid_timestamp", field: "endedAt" });
});

test("未知字段保留，但不能替代必填校验（summary 依旧必须合法）", () => {
  const input = validEnvelope();
  input.note = "额外审计字段";
  input.text = "原始结果文本";
  const envelope = normalizeEnvelope(input);
  assert.equal(envelope.note, "额外审计字段");
  assert.equal(envelope.text, "原始结果文本");

  const cheating = validEnvelope();
  cheating.summary = 42;
  cheating.textSummary = "想用未知字段替代";
  throwsArtifact(() => normalizeEnvelope(cheating), { code: "invalid_summary", field: "summary" });
});

// ---------------------------------------------------------------------------
// validateEnvelope / envelopeDigest / publicEnvelope
// ---------------------------------------------------------------------------

test("validateEnvelope：合法 true + 空 errors；非法 false + 全量 errors 且不抛", () => {
  const ok = validateEnvelope(validEnvelope(), EXPECTED);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.envelope.schemaVersion, 1);

  const invalidFixture = readFixture("result-envelope.invalid.json");
  const result = validateEnvelope(invalidFixture);
  assert.equal(result.ok, false);
  assert.equal(result.envelope, null);
  assert.ok(result.errors.length >= 8, `期望收集到多项错误，实际 ${result.errors.length}`);
  const codes = new Set(result.errors.map((entry) => entry.code));
  for (const code of [
    "schema_version_unsupported",
    "identity_missing",
    "invalid_status",
    "invalid_summary",
    "invalid_hash",
    "invalid_identifier",
    "invalid_boolean",
    "invalid_revision",
    "invalid_timestamp",
  ]) {
    assert.ok(codes.has(code), `errors 缺少 ${code}；实际 ${[...codes].join(",")}`);
  }
  for (const entry of result.errors) {
    assert.equal(typeof entry.code, "string");
    assert.equal(typeof entry.message, "string");
    assert.ok("field" in entry);
  }
});

test("validateEnvelope：expected 不匹配时 ok=false 且给出 identity_mismatch", () => {
  const result = validateEnvelope(validEnvelope(), { nodeId: "u2" });
  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].code, "identity_mismatch");
  assert.equal(result.errors[0].field, "nodeId");
});

test("envelopeDigest 确定性：键顺序无关、归一前后一致、内容变化即变化", () => {
  const first = validEnvelope();
  const second = validEnvelope();
  // 打乱顶层键顺序（对象语义不变）
  const reordered = Object.fromEntries(Object.entries(second).reverse());
  assert.equal(envelopeDigest(first), envelopeDigest(reordered));
  assert.equal(envelopeDigest(first), envelopeDigest(normalizeEnvelope(first)));
  assert.equal(envelopeDigest(first).length, 64);
  assert.equal(isSha256Hex(envelopeDigest(first)), true);

  const changed = validEnvelope();
  changed.summary = "另一个结论";
  assert.notEqual(envelopeDigest(changed), envelopeDigest(first));

  const withUnknown = validEnvelope();
  withUnknown.text = "额外文本";
  assert.notEqual(envelopeDigest(withUnknown), envelopeDigest(first), "未知字段同样进入 digest，不能静默夹带");
});

test("publicEnvelope 投影不含原文，只保留 hash/bytes，并附 digest", () => {
  const envelope = validEnvelope();
  envelope.text = "绝密原文不该出现";
  envelope.raw = "绝密原文不该出现";
  envelope.textBlob.content = "绝密原文不该出现";
  envelope.internalNote = "内部备注";

  const projection = publicEnvelope(envelope);
  const serialized = JSON.stringify(projection);
  assert.equal(serialized.includes("绝密原文不该出现"), false);
  assert.equal("text" in projection, false);
  assert.equal("raw" in projection, false);
  assert.equal("internalNote" in projection, false);
  assert.deepEqual(Object.keys(projection.textBlob).sort(), ["bytes", "hash"]);
  assert.equal(projection.digest, envelopeDigest(envelope));
  assert.deepEqual(projection.artifacts, envelope.artifacts);
  assert.deepEqual(projection.addenda, envelope.addenda);
  // digest 是派生字段：调用方传入的旧值不会被透传；重投影仍可归一且给出合法 digest
  assert.equal("digest" in normalizeEnvelope({ ...validEnvelope(), digest: "forged" }), false);
  const reprojected = publicEnvelope(projection);
  assert.equal(isSha256Hex(reprojected.digest), true);
  assert.equal(reprojected.digest, envelopeDigest(projection));

  const broken = validEnvelope();
  broken.status = "bogus";
  throwsArtifact(() => publicEnvelope(broken), { code: "invalid_status" });
});

// ---------------------------------------------------------------------------
// normalizeArtifact
// ---------------------------------------------------------------------------

test("normalizeArtifact：缺省 artifactId 由内容确定性推导（af_ + 12 hex）", () => {
  const input = {
    workspaceId: "ws-main",
    path: "./docs/a.md",
    hash: HEX_A,
    bytes: 3,
  };
  const first = normalizeArtifact(input, { workspaces: ["ws-main"] });
  const second = normalizeArtifact(input, { workspaces: ["ws-main"] });
  assert.match(first.artifactId, /^af_[0-9a-f]{12}$/);
  assert.deepEqual(first, second);
  assert.equal(first.path, "docs/a.md");

  const explicit = normalizeArtifact({ ...input, artifactId: "af_custom00001" }, { workspaces: ["ws-main"] });
  assert.equal(explicit.artifactId, "af_custom00001");

  // 内容不同 → id 不同
  const other = normalizeArtifact({ ...input, hash: HEX_B }, { workspaces: ["ws-main"] });
  assert.notEqual(other.artifactId, first.artifactId);
});

test("normalizeArtifact：workspaceId 未注册即拒绝；注册表支持三种形状", () => {
  const base = { path: "docs/a.md", hash: HEX_A, bytes: 1 };
  throwsArtifact(() => normalizeArtifact({ ...base, workspaceId: "ws-unknown" }, { workspaces: ["ws-main"] }), {
    code: "workspace_unregistered",
    field: "workspaceId",
  });
  throwsArtifact(() => normalizeArtifact({ ...base, workspaceId: "ws-main" }), {
    code: "workspace_unregistered",
  });

  assert.doesNotThrow(() => normalizeArtifact({ ...base, workspaceId: "ws-main" }, { workspaces: ["ws-main"] }));
  assert.doesNotThrow(() => normalizeArtifact(
    { ...base, workspaceId: "ws-main" },
    { workspaces: [{ workspaceId: "ws-main", root: "/tmp/ws" }] },
  ));
  assert.doesNotThrow(() => normalizeArtifact(
    { ...base, workspaceId: "ws-main" },
    { workspaces: { "ws-main": { root: "/tmp/ws" } } },
  ));
  assert.doesNotThrow(() => normalizeArtifact(
    { ...base, workspaceId: "ws-main" },
    { workspaces: { "ws-main": "/tmp/ws" } },
  ));
});

test("normalizeArtifact：路径/hash/bytes 的负向矩阵", () => {
  const base = { workspaceId: "ws-main", hash: HEX_A, bytes: 1 };
  for (const [path, code] of [
    ["../x.md", "path_escape"],
    ["a/../../b.md", "path_escape"],
    ["/abs.md", "path_absolute"],
    ["a\\b.md", "path_backslash"],
    ["a//b.md", "path_empty_segment"],
    ["a\u0007b.md", "path_control"],
    ["", "path_empty"],
  ]) {
    throwsArtifact(() => normalizeArtifact({ ...base, path }, { workspaces: ["ws-main"] }), { code });
  }
  throwsArtifact(
    () => normalizeArtifact({ ...base, path: "a.md", hash: "xyz" }, { workspaces: ["ws-main"] }),
    { code: "invalid_hash" },
  );
  throwsArtifact(
    () => normalizeArtifact({ ...base, path: "a.md", bytes: -2 }, { workspaces: ["ws-main"] }),
    { code: "invalid_bytes" },
  );
  throwsArtifact(
    () => normalizeArtifact({ ...base, path: "a.md", artifactId: "" }, { workspaces: ["ws-main"] }),
    { code: "invalid_artifact_id" },
  );
});

test("normalizeArtifactPath 可直接复用：拒绝平台相关/越界写法", () => {
  assert.equal(normalizeArtifactPath("./a/b.md"), "a/b.md");
  assert.equal(normalizeArtifactPath("a/b.md"), "a/b.md");
  assert.throws(() => normalizeArtifactPath("/a.md"), (error) => error.code === "path_absolute");
  assert.throws(() => normalizeArtifactPath("C:\\a.md"), (error) => error.code === "path_backslash");
  assert.throws(() => normalizeArtifactPath("a/../b.md"), (error) => error.code === "path_escape");
  assert.throws(() => normalizeArtifactPath("."), (error) => error.code === "path_empty");
  assert.throws(() => normalizeArtifactPath("   "), (error) => error.code === "path_empty");
  assert.throws(() => normalizeArtifactPath("a/ /b.md"), (error) => error.code === "path_empty_segment");
  assert.throws(() => normalizeArtifactPath("a\u0000b.md"), (error) => error.code === "path_control");
});

// ---------------------------------------------------------------------------
// checkArtifactPath
// ---------------------------------------------------------------------------

const FAKE_ROOT = "/tmp/agent-cluster-artifacts-ws";

function checkPath(overrides = {}) {
  return checkArtifactPath({
    workspaceId: "ws-main",
    path: "docs/a.md",
    workspaces: { "ws-main": FAKE_ROOT },
    ...overrides,
  });
}

test("checkArtifactPath：合法相对路径通过并归一，返回根内绝对路径", () => {
  const result = checkPath({ path: "./docs/a.md" });
  assert.equal(result.ok, true);
  assert.equal(result.normalized, "docs/a.md");
  assert.equal(result.reason, null);
  assert.equal(result.absolute, `${FAKE_ROOT}/docs/a.md`);
  assert.equal(result.workspaceId, "ws-main");
  assert.equal(result.matchedScope, null);
  assert.equal(result.realpath, null);
});

test("checkArtifactPath：路径逃逸矩阵逐项拒绝（含 reason 区分）", () => {
  const cases = [
    ["../escape.md", "path_escape"],
    ["a/../../b.md", "path_escape"],
    ["/etc/passwd", "path_absolute"],
    ["C:/windows", "path_absolute"],
    ["docs\\a.md", "path_backslash"],
    ["docs//a.md", "path_empty_segment"],
    ["docs/\na.md", "path_control"],
  ];
  for (const [path, reason] of cases) {
    const result = checkPath({ path });
    assert.equal(result.ok, false, `路径 ${JSON.stringify(path)} 必须拒绝`);
    assert.equal(result.reason, reason);
    assert.equal(result.normalized, null);
  }
});

test("checkArtifactPath：workspaceId 未注册 / root 缺失或非绝对 → 拒绝", () => {
  assert.equal(checkPath({ workspaceId: "ws-other" }).reason, "workspace_unregistered");
  assert.equal(checkPath({ workspaceId: "../ws" }).reason, "invalid_workspace_id");
  assert.equal(checkPath({ workspaces: {} }).reason, "workspace_unregistered");
  assert.equal(checkPath({ workspaces: ["ws-main"] }).reason, "workspace_root_invalid");
  assert.equal(checkPath({ workspaces: { "ws-main": "relative/root" } }).reason, "workspace_root_invalid");
  // 注册表本身畸形 → 明确拒绝而不是抛
  const badRegistry = checkArtifactPath({
    workspaceId: "ws-main",
    path: "a.md",
    workspaces: 42,
  });
  assert.equal(badRegistry.ok, false);
  assert.equal(badRegistry.reason, "invalid_workspaces");
});

test("checkArtifactPath：writeScope 命中/越界/空数组/非法类型", () => {
  const okDir = checkPath({ writeScopes: ["docs"] });
  assert.equal(okDir.ok, true);
  assert.equal(okDir.matchedScope, "docs");

  const okDirSlash = checkPath({ writeScopes: ["docs/"] });
  assert.equal(okDirSlash.ok, true);
  assert.equal(okDirSlash.matchedScope, "docs/");

  const okFile = checkPath({ writeScopes: ["docs/a.md"] });
  assert.equal(okFile.ok, true);

  const okObject = checkPath({ writeScopes: [{ path: "docs" }] });
  assert.equal(okObject.ok, true);

  assert.equal(checkPath({ writeScopes: ["other/"] }).reason, "write_scope_denied");
  assert.equal(checkPath({ writeScopes: ["docs/a.md.bak"] }).reason, "write_scope_denied");
  assert.equal(checkPath({ writeScopes: ["docs/../other"] }).reason, "write_scope_denied");
  assert.equal(checkPath({ writeScopes: ["docs/*.md"] }).reason, "write_scope_denied", "通配符 scope 不授予权限");
  assert.equal(checkPath({ writeScopes: [] }).reason, "write_scope_denied", "显式空数组表示不给写权限");
  assert.equal(checkPath({ writeScopes: "docs" }).reason, "invalid_write_scopes");
});

test("checkArtifactPath：symlink 默认拒绝；allowSymlink 时必须由 realpath 证明仍在根内", () => {
  const ws = makeWorkspace({ files: { "docs/a.md": "hello" } });
  try {
    ws.symlink("link-in.md", ws.abs("docs/a.md"));
    ws.symlink("link-out.md", "/etc/hosts");
    const workspaces = { "ws-main": ws.root };
    const lstat = (abs) => lstatSync(abs);
    const realpath = (abs) => realpathSync(abs);

    // 根内符号链接也默认拒绝（默认拒绝，不猜目标）
    const deniedIn = checkArtifactPath({
      workspaceId: "ws-main", path: "link-in.md", workspaces, lstat, realpath,
    });
    assert.equal(deniedIn.ok, false);
    assert.equal(deniedIn.reason, "symlink_denied");

    // allowSymlink 但指向根外 → realpath 逃逸
    const escape = checkArtifactPath({
      workspaceId: "ws-main", path: "link-out.md", workspaces, lstat, realpath, allowSymlink: true,
    });
    assert.equal(escape.ok, false);
    assert.equal(escape.reason, "realpath_escape");

    // allowSymlink 且指向根内真实文件 → 通过
    const allowed = checkArtifactPath({
      workspaceId: "ws-main", path: "link-in.md", workspaces, lstat, realpath, allowSymlink: true,
    });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.normalized, "link-in.md");
    assert.equal(allowed.realpath, realpathSync(ws.abs("docs/a.md")));

    // allowSymlink 但没给 realpath → 无法证明，拒绝
    const unverifiable = checkArtifactPath({
      workspaceId: "ws-main", path: "link-in.md", workspaces, lstat, allowSymlink: true,
    });
    assert.equal(unverifiable.reason, "symlink_unverifiable");

    // 普通文件（非链接）不受影响
    const regular = checkArtifactPath({
      workspaceId: "ws-main", path: "docs/a.md", workspaces, lstat, realpath,
    });
    assert.equal(regular.ok, true);
  } finally {
    ws.cleanup();
  }
});

test("checkArtifactPath：中间目录 symlink 由 realpath 兜住；不存在的文件不视为逃逸", () => {
  const ws = makeWorkspace({ files: { "real/a.md": "x" } });
  try {
    ws.symlink("escape-dir", "/etc"); // 目录级符号链接，lstat 只查最终路径时发现不了
    const realpath = (abs) => realpathSync(abs);
    const viaDir = checkArtifactPath({
      workspaceId: "ws-main",
      path: "escape-dir/passwd",
      workspaces: { "ws-main": ws.root },
      realpath,
    });
    assert.equal(viaDir.ok, false);
    assert.equal(viaDir.reason, "realpath_escape");

    // 目标文件不存在：realpath 返回 null → 不判逃逸，freshness 交给 verifyArtifactHash
    const root = "/tmp/agent-cluster-missing-ws";
    const missing = checkArtifactPath({
      workspaceId: "ws-main",
      path: "not-yet.md",
      workspaces: { "ws-main": root },
      realpath: (abs) => (abs === root ? root : null),
    });
    assert.equal(missing.ok, true);
    assert.equal(missing.realpath, null);
  } finally {
    ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// verifyArtifactHash / artifactStatus
// ---------------------------------------------------------------------------

test("verifyArtifactHash：available / changed / missing 与非法 actual hash", () => {
  const artifact = { hash: HEX_A, bytes: 10 };
  assert.deepEqual(verifyArtifactHash({ artifact, actualHash: HEX_A }), {
    ok: true,
    status: "available",
    expected: HEX_A,
    actual: HEX_A,
    reason: null,
  });
  const changed = verifyArtifactHash({ artifact, actualHash: HEX_B });
  assert.equal(changed.ok, false);
  assert.equal(changed.status, "changed");
  assert.equal(changed.reason, "hash_mismatch");

  const missing = verifyArtifactHash({ artifact, actualHash: null });
  assert.equal(missing.ok, false);
  assert.equal(missing.status, "missing");
  assert.equal(missing.actual, null);
  assert.equal(verifyArtifactHash({ artifact }).status, "missing");

  const malformed = verifyArtifactHash({ artifact, actualHash: "not-a-hash" });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.status, "changed");
  assert.equal(malformed.reason, "invalid_actual_hash");

  // 大小写不构成不同版本
  assert.equal(verifyArtifactHash({ artifact, actualHash: HEX_A.toUpperCase() }).status, "available");

  throwsArtifact(() => verifyArtifactHash({ artifact: null, actualHash: HEX_A }), { code: "invalid_artifact" });
  throwsArtifact(() => verifyArtifactHash({ artifact: "artifact" }), { code: "invalid_artifact" });
  throwsArtifact(() => verifyArtifactHash({ artifact: { bytes: 1 }, actualHash: HEX_A }), { code: "invalid_hash" });
});

test("artifactStatus：available / changed / missing / contentExpired 四态", () => {
  const recorded = { hash: HEX_A };
  assert.equal(artifactStatus(recorded, HEX_A), "available");
  assert.equal(artifactStatus(recorded, HEX_B), "changed");
  assert.equal(artifactStatus(recorded, null), "missing");
  assert.equal(artifactStatus(recorded, undefined), "missing");
  // 只有“内容按策略过期且当前不可得”才是 contentExpired
  assert.equal(artifactStatus({ hash: HEX_A, expired: true }, null), "contentExpired");
  assert.equal(artifactStatus({ hash: HEX_A, expired: true }, HEX_A), "available");
  assert.equal(artifactStatus({ hash: HEX_A, expired: false }, null), "missing");
  assert.equal(artifactStatus(recorded, "garbage"), "changed", "拿不到合法 hash 不能判定同版本");
  assert.equal(ARTIFACT_STATUSES.includes(artifactStatus(recorded, HEX_B)), true);
  throwsArtifact(() => artifactStatus({ hash: "bad" }, null), { code: "invalid_hash" });
});
