import assert from "node:assert/strict";
import test from "node:test";
import {
  CAMPAIGN_TOMBSTONES_FILE, CAMPAIGN_TOMBSTONES_KIND, CAMPAIGN_TOMBSTONES_VERSION,
  CampaignTombstoneError, buildCampaignTombstones, parseCampaignTombstones,
  serializeCampaignTombstones, validateCampaignTombstones,
} from "../lib/campaign-tombstones.js";
import { assertSafeId } from "../lib/commit-writer.js";

const FIXED = "2026-01-01T00:00:00.000Z";
const DIGEST = "a".repeat(64);
const TOMBSTONE_KEYS = ["version", "kind", "instanceId", "planDigest", "updatedAt", "campaignIds"];

function validDoc(overrides = {}) {
  return {
    version: CAMPAIGN_TOMBSTONES_VERSION,
    kind: CAMPAIGN_TOMBSTONES_KIND,
    instanceId: "default",
    planDigest: DIGEST,
    updatedAt: FIXED,
    campaignIds: ["c1", "c2"],
    ...overrides,
  };
}

function assertTombstoneError(fn, code, field) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof CampaignTombstoneError, `expected CampaignTombstoneError, got ${error?.name}: ${error?.message}`);
    assert.ok(error instanceof Error);
    assert.equal(error.code, code);
    assert.ok("field" in error, "error 必须带 field 属性");
    if (field !== undefined) assert.equal(error.field, field);
    assert.equal(typeof error.message, "string");
    assert.ok(error.message.length > 0);
    return true;
  });
}

/** 与 commit-writer.assertSafeId 做同口径对比。 */
function safeIdAccepts(id) {
  try {
    assertSafeId(id, "campaignId");
    return true;
  } catch {
    return false;
  }
}

function tombstoneAccepts(id) {
  try {
    validateCampaignTombstones(validDoc({ campaignIds: [id] }));
    return true;
  } catch (error) {
    assert.ok(error instanceof CampaignTombstoneError);
    return false;
  }
}

test("constants: 版本、kind、文件名固定", () => {
  assert.equal(CAMPAIGN_TOMBSTONES_VERSION, 1);
  assert.equal(CAMPAIGN_TOMBSTONES_KIND, "campaign-tombstones");
  assert.equal(CAMPAIGN_TOMBSTONES_FILE, "campaign-tombstones.json");
});

test("validate: 合法文档返回规范化副本，不改入参，键顺序固定", () => {
  const campaignIds = ["c1", "c2"];
  const doc = validDoc({ campaignIds });
  const frozen = Object.freeze({ ...doc, campaignIds: Object.freeze([...campaignIds]) });
  const normalized = validateCampaignTombstones(frozen, { instanceId: "default" });
  assert.deepEqual(normalized, doc);
  assert.notStrictEqual(normalized, frozen);
  assert.notStrictEqual(normalized.campaignIds, frozen.campaignIds);
  assert.deepEqual(Object.keys(normalized), TOMBSTONE_KEYS);
  assert.deepEqual(frozen.campaignIds, ["c1", "c2"], "入参未被修改");

  assert.equal(validateCampaignTombstones(validDoc()).instanceId, "default", "不传 instanceId 时只做 schema 校验");
  assert.deepEqual(validateCampaignTombstones(validDoc({ campaignIds: [] })).campaignIds, []);
  assert.equal(validateCampaignTombstones(validDoc({ updatedAt: "2026-01-01T00:00:00+08:00" })).updatedAt, "2026-01-01T00:00:00+08:00");
});

test("validate: 非对象文档与顶层缺键/多键被拒", () => {
  for (const bad of [null, undefined, [], "doc", 1, true]) {
    assertTombstoneError(() => validateCampaignTombstones(bad), "invalid_document", null);
  }
  for (const key of TOMBSTONE_KEYS) {
    const doc = validDoc();
    delete doc[key];
    assertTombstoneError(() => validateCampaignTombstones(doc), "missing_field", key);
  }
  assertTombstoneError(() => validateCampaignTombstones(validDoc({ extra: true })), "unexpected_field", "extra");
  assertTombstoneError(() => validateCampaignTombstones(validDoc({ campaignids: [] })), "unexpected_field", "campaignids");
});

test("validate: version / kind / instanceId 严格（含实例不匹配）", () => {
  for (const bad of [0, 2, "1", null]) {
    assertTombstoneError(() => validateCampaignTombstones(validDoc({ version: bad })), "invalid_version", "version");
  }
  for (const bad of [null, "campaign-tombstone", "other", 1]) {
    assertTombstoneError(() => validateCampaignTombstones(validDoc({ kind: bad })), "invalid_kind", "kind");
  }
  for (const bad of ["", "a/b", "con", "../x", 123]) {
    assertTombstoneError(() => validateCampaignTombstones(validDoc({ instanceId: bad })), "invalid_instance", "instanceId");
  }
  assertTombstoneError(
    () => validateCampaignTombstones(validDoc({ instanceId: "other" }), { instanceId: "default" }),
    "instance_mismatch",
    "instanceId",
  );
  assertTombstoneError(
    () => validateCampaignTombstones(validDoc(), { instanceId: "a/b" }),
    "invalid_instance",
    "options.instanceId",
  );
});

test("validate: planDigest / updatedAt 严格失败", () => {
  const badDigests = [
    "A".repeat(64), "a".repeat(63), "a".repeat(65), `${"a".repeat(63)}g`,
    ` ${"a".repeat(63)}`, "0".repeat(63), 123, null,
  ];
  for (const bad of badDigests) {
    assertTombstoneError(() => validateCampaignTombstones(validDoc({ planDigest: bad })), "invalid_digest", "planDigest");
  }
  const badTimes = [
    "", "not-a-time", "2026-01-01", "2026-01-01T00:00:00", "2026-1-1T00:00:00Z",
    "2026-02-30T00:00:00.000Z", "2026-01-01T24:00:00Z", "2026-01-01T00:00:60Z",
    "2026-01-01T00:00:00+24:00", "2026-01-01T00:00:00.123456Z", 1767225600000, null,
  ];
  for (const bad of badTimes) {
    assertTombstoneError(() => validateCampaignTombstones(validDoc({ updatedAt: bad })), "invalid_updated_at", "updatedAt");
  }
  for (const good of ["2026-01-01T00:00:00Z", "2026-01-01T00:00:00.1+08:00", "2026-12-31T23:59:59.999-05:00"]) {
    assert.equal(validateCampaignTombstones(validDoc({ updatedAt: good })).updatedAt, good);
  }
});

test("validate: campaignIds 必须字符串数组、精确安全 id、唯一且升序；空数组合法", () => {
  for (const bad of ["c1", {}, null, 1]) {
    assertTombstoneError(() => validateCampaignTombstones(validDoc({ campaignIds: bad })), "invalid_campaign_ids", "campaignIds");
  }
  assertTombstoneError(() => validateCampaignTombstones(validDoc({ campaignIds: [123] })), "invalid_campaign_id", "campaignIds[0]");
  const unsafe = [
    "", ".", "..", "a/b", "a\\b", "con", "con.txt", "lpt9", "a.", "a ", "a\u0000b",
    "a".repeat(129), "*", "c*", "c1/../x", "-lead", "a b", "C:\\x", "c1\n", "$c1",
  ];
  for (const id of unsafe) {
    assertTombstoneError(
      () => validateCampaignTombstones(validDoc({ campaignIds: [id] })),
      "invalid_campaign_id",
      "campaignIds[0]",
    );
  }
  assertTombstoneError(() => validateCampaignTombstones(validDoc({ campaignIds: ["c1", "c1"] })), "duplicate_campaign_id", "campaignIds[1]");
  assertTombstoneError(() => validateCampaignTombstones(validDoc({ campaignIds: ["c2", "c1"] })), "unsorted_campaign_ids", "campaignIds[1]");
  assert.deepEqual(validateCampaignTombstones(validDoc({ campaignIds: [] })).campaignIds, [], "空数组等价空清单");
  assert.deepEqual(
    validateCampaignTombstones(validDoc({ campaignIds: ["Z9", "c1", "c1-keep", "c1.sub", "c10"] })).campaignIds,
    ["Z9", "c1", "c1-keep", "c1.sub", "c10"],
    "按 code point 升序（大写先于小写，c1 先于 c10）",
  );
});

test("validate: campaign id 与 commit-writer.assertSafeId 同口径", () => {
  const ids = [
    "c1", "c1-keep", "c10", "c1.sub", "a..b", "a_b", "Z9", "con", "con.txt", "CON",
    "com1", "lpt9", "a.", "a ", "a/b", "a\\b", "a\u0000b", "", ".", "..", "-x", "x y",
    "a".repeat(128), "a".repeat(129), "c1/..", "c$1", "conin$", "c1\n", " . ",
  ];
  for (const id of ids) {
    assert.equal(tombstoneAccepts(id), safeIdAccepts(id), `id=${JSON.stringify(id)} 的口径必须一致`);
  }
});

test("parse: JSON 解析 + schema 校验，失败抛 CampaignTombstoneError", () => {
  const doc = validDoc();
  assert.deepEqual(parseCampaignTombstones(serializeCampaignTombstones(doc), { instanceId: "default" }), doc);
  for (const raw of ["", "{", "not json", "\uFEFF{}", "[1,2]"]) {
    assert.throws(() => parseCampaignTombstones(raw), (error) => {
      assert.ok(error instanceof CampaignTombstoneError);
      assert.ok(["invalid_json", "invalid_document"].includes(error.code));
      return true;
    });
  }
  assertTombstoneError(() => parseCampaignTombstones("null"), "invalid_document", null);
  assertTombstoneError(() => parseCampaignTombstones("{}"), "missing_field", "version");
  assertTombstoneError(() => parseCampaignTombstones(null), "invalid_json", null);
  assertTombstoneError(() => parseCampaignTombstones(Buffer.from("{}")), "invalid_json", null);
  assertTombstoneError(
    () => parseCampaignTombstones(serializeCampaignTombstones(validDoc()), { instanceId: "other" }),
    "instance_mismatch",
    "instanceId",
  );
});

test("serialize: 固定 2 空格缩进 + 末尾换行，非法文档拒绝", () => {
  const doc = validDoc();
  const text = serializeCampaignTombstones(doc);
  const expected = `${JSON.stringify({
    version: 1,
    kind: "campaign-tombstones",
    instanceId: "default",
    planDigest: DIGEST,
    updatedAt: FIXED,
    campaignIds: ["c1", "c2"],
  }, null, 2)}\n`;
  assert.equal(text, expected);
  assert.ok(text.endsWith("\n"));
  assert.deepEqual(parseCampaignTombstones(text), doc);
  assert.equal(serializeCampaignTombstones(parseCampaignTombstones(text)), text, "序列化确定且可往返");
  assertTombstoneError(() => serializeCampaignTombstones(validDoc({ extra: 1 })), "unexpected_field", "extra");
});

test("build: 生成升序唯一文档；重复/非法输入拒绝而非静默接受", () => {
  const doc = buildCampaignTombstones({
    instanceId: "default",
    planDigest: DIGEST,
    updatedAt: FIXED,
    campaignIds: ["c2", "c10", "c1"],
  });
  assert.deepEqual(doc.campaignIds, ["c1", "c10", "c2"]);
  assert.deepEqual(Object.keys(doc), TOMBSTONE_KEYS);
  assert.deepEqual(validateCampaignTombstones(doc, { instanceId: "default" }), doc);
  assert.deepEqual(
    buildCampaignTombstones({ instanceId: "default", planDigest: DIGEST, updatedAt: FIXED, campaignIds: [] }).campaignIds,
    [],
  );

  assertTombstoneError(
    () => buildCampaignTombstones({ instanceId: "default", planDigest: DIGEST, updatedAt: FIXED, campaignIds: ["c1", "c2", "c1"] }),
    "duplicate_campaign_id",
    "campaignIds[2]",
  );
  assertTombstoneError(
    () => buildCampaignTombstones({ instanceId: "default", planDigest: DIGEST, updatedAt: FIXED, campaignIds: ["../x"] }),
    "invalid_campaign_id",
    "campaignIds[0]",
  );
  assertTombstoneError(
    () => buildCampaignTombstones({ instanceId: "default", planDigest: DIGEST, updatedAt: FIXED, campaignIds: "*" }),
    "invalid_campaign_ids",
    "campaignIds",
  );
  assertTombstoneError(
    () => buildCampaignTombstones({ instanceId: "default", planDigest: "bad", updatedAt: FIXED, campaignIds: [] }),
    "invalid_digest",
    "planDigest",
  );
  assertTombstoneError(
    () => buildCampaignTombstones({ instanceId: "default", planDigest: DIGEST, updatedAt: "bad", campaignIds: [] }),
    "invalid_updated_at",
    "updatedAt",
  );
  assertTombstoneError(
    () => buildCampaignTombstones({ instanceId: "", planDigest: DIGEST, updatedAt: FIXED, campaignIds: [] }),
    "invalid_instance",
    "instanceId",
  );
});
