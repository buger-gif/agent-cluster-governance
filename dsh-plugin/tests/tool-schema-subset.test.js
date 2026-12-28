/**
 * DSH 工具注册只接受「受支持的 JSON Schema 子集」：
 * 单标量 type（不允许 type 数组）、oneOf（不支持 anyOf）、
 * properties/required/additionalProperties/items/enum/const，
 * 以及 description/title/default/examples 注解。
 *
 * 违规（例如 `type: ["string","integer"]` 或 `minimum`）会让
 * ctx.tools.register 直接抛 JsonSchemaError，且发生在创建工具的
 * 同一个 effect 里 —— 一个坏 schema 会导致该插件所有工具在宿主里
 * 全部消失（2026-12-15 真实故障：cluster_* 工具在 GUI 里完全不可见）。
 * 这个测试把「注册前必须通过 schema 子集」钉死在单测里。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createClusterTools } from "../lib/tools.js";
import { createWorkspaceToolDefinitions } from "../lib/workspace-tools.js";
import { createPeerTools } from "../lib/peer-comm.js";

const SCHEMA_TYPES = ["object", "array", "string", "number", "integer", "boolean", "null"];
const CONSTRAINT_KEYWORDS = new Set(["type", "oneOf", "properties", "required", "additionalProperties", "items", "enum", "const"]);
const ANNOTATION_KEYWORDS = new Set(["description", "title", "default", "examples"]);
const ONE_OF_SIBLING_KEYWORDS = ["properties", "required", "additionalProperties", "items", "enum", "const"];

const isPlainRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function checkSchemaNode(node, path, violations, seen = new Set()) {
  if (!isPlainRecord(node)) {
    violations.push(`${path} must be a schema object`);
    return;
  }
  if (seen.has(node)) {
    violations.push(`${path} is circular`);
    return;
  }
  seen.add(node);
  for (const key of Object.keys(node)) {
    if (CONSTRAINT_KEYWORDS.has(key) || ANNOTATION_KEYWORDS.has(key)) continue;
    violations.push(`${path}.${key} is not a supported keyword`);
  }
  if (Object.hasOwn(node, "description") && typeof node.description !== "string") violations.push(`${path}.description must be a string`);
  const hasType = Object.hasOwn(node, "type");
  const hasOneOf = Object.hasOwn(node, "oneOf");
  if (hasType && hasOneOf) {
    violations.push(`${path} cannot declare both type and oneOf`);
    return;
  }
  if (!hasType && !hasOneOf) {
    for (const key of ONE_OF_SIBLING_KEYWORDS) if (Object.hasOwn(node, key)) violations.push(`${path}.${key} requires type or oneOf`);
    return;
  }
  if (hasOneOf) {
    const oneOf = node.oneOf;
    if (!Array.isArray(oneOf) || oneOf.length < 2) violations.push(`${path}.oneOf must be an array of at least two schemas`);
    else oneOf.forEach((schema, index) => checkSchemaNode(schema, `${path}.oneOf[${index}]`, violations, seen));
    return;
  }
  const type = node.type;
  if (typeof type !== "string" || !SCHEMA_TYPES.includes(type)) {
    violations.push(Array.isArray(type) ? `${path}.type must be a single type string` : `${path}.type must be one of ${SCHEMA_TYPES.join("/")}`);
    return;
  }
  const keywordTypes = {
    properties: ["object"],
    required: ["object"],
    additionalProperties: ["object"],
    items: ["array"],
    enum: ["string", "number", "integer", "boolean", "null"],
    const: ["string", "number", "integer", "boolean", "null"],
  };
  for (const [key, types] of Object.entries(keywordTypes)) {
    if (Object.hasOwn(node, key) && !types.includes(type)) violations.push(`${path}.${key} is not supported on type "${type}"`);
  }
  if (type === "object") {
    if (Object.hasOwn(node, "properties")) {
      if (!isPlainRecord(node.properties)) violations.push(`${path}.properties must be an object of schemas`);
      else for (const [key, schema] of Object.entries(node.properties)) checkSchemaNode(schema, `${path}.properties.${key}`, violations, seen);
    }
    if (Object.hasOwn(node, "required") && !Array.isArray(node.required)) violations.push(`${path}.required must be an array`);
    if (Object.hasOwn(node, "additionalProperties") && typeof node.additionalProperties !== "boolean") violations.push(`${path}.additionalProperties must be a boolean`);
  } else if (type === "array" && Object.hasOwn(node, "items")) {
    checkSchemaNode(node.items, `${path}.items`, violations, seen);
  }
}

function validateToolDefinition(definition) {
  const violations = [];
  checkSchemaNode(definition.parameters, `${definition.name}.parameters`, violations);
  if (definition.output?.schema === undefined) violations.push(`${definition.name}.output.schema missing`);
  else checkSchemaNode(definition.output.schema, `${definition.name}.output.schema`, violations);
  return violations;
}

const definitions = () => [
  ...createClusterTools({ engine: {}, version: "0.0.0" }),
  ...createPeerTools({ engine: {} }),
  ...createWorkspaceToolDefinitions({}),
];

test("每个注册到宿主的工具 schema 都在 DSH 支持子集内", () => {
  const all = definitions();
  assert.ok(all.length > 0);
  const broken = all.flatMap((definition) => validateToolDefinition(definition));
  assert.deepEqual(broken, [], `schema 违规会导致整批工具注册失败：\n${broken.join("\n")}`);
});

test("工具定义具备注册必需字段（name/description/parameters/output.schema+render/execute）", () => {
  for (const definition of definitions()) {
    assert.equal(typeof definition.name, "string");
    assert.ok(definition.name.length > 0);
    assert.equal(typeof definition.description, "string");
    assert.equal(typeof definition.execute, "function");
    assert.equal(typeof definition.output?.render, "function");
    assert.equal(definition.parameters?.type, "object");
  }
});

test("工具名唯一，且不使用宿主保留名 run_code", () => {
  const names = definitions().map((definition) => definition.name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(!names.includes("run_code"));
});
