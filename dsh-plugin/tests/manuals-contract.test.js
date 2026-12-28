/**
 * manuals-contract.test.js — 角色手册「输出契约」段（W66）。
 *
 * 覆盖：executor/verifier 手册说明 artifacts 可省略或 []、正确五字段形状、
 * 禁止自造 {type,ref,note}，并保持原角色职责与验收清单；版本仍为 1（hash 由 ManualStore 自动算）。
 */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ManualStore, renderManual } from "../lib/manuals.js";

const BUNDLED = fileURLToPath(new URL("../skill/manuals", import.meta.url));

test("manuals: executor/verifier 输出契约可发现（artifacts 可省略或 []，填写须为五字段真实元数据）（W66）", () => {
  const store = new ManualStore({ dirs: [{ path: BUNDLED, origin: "builtin" }] }).init();
  assert.deepEqual(store.errors, []);
  for (const [id, role] of [["executor", "executor"], ["verifier", "verifier"]]) {
    const manual = store.get(id);
    assert.ok(manual, `缺少内置手册 ${id}`);
    assert.equal(manual.role, role);
    assert.equal(manual.version, id === "executor" ? "2" : "1");
    assert.match(manual.hash, /^[a-f0-9]{64}$/);
    assert.ok(manual.checklist.length >= 2, `${id} 验收清单应保持`);
    assert.ok(manual.body.includes("## 输出契约"), `${id} 缺少「输出契约」段`);
    assert.ok(manual.body.includes("`artifacts` **可省略或写 `[]`**"), `${id} 未说明 artifacts 可省略或 []`);
    for (const field of ["artifactId", "workspaceId", "path", "hash", "bytes"]) {
      assert.ok(manual.body.includes(`"${field}"`), `${id} 输出契约缺少 ${field} 字段`);
    }
    assert.ok(manual.body.includes("64位小写sha256 hex"), `${id} 未说明 hash 格式`);
    assert.ok(manual.body.includes("非负整数"), `${id} 未说明 bytes 格式`);
    assert.ok(manual.body.includes('{"type":"file","ref":"...","note":"..."}'), `${id} 未禁止把 evidence 对象写进 artifacts`);
    assert.ok(manual.body.includes("strictEnvelope"), `${id} 未说明非法信封会被 strictEnvelope 拒收`);
    assert.ok(manual.body.includes("actualModel"), `${id} 未提及常见缺失字段 actualModel/envelope`);
    const rendered = renderManual(manual);
    assert.ok(rendered.startsWith("## 角色手册\n"));
    assert.ok(!rendered.includes("角色手册（"), `${id} 渲染头不得暴露内部手册 id 与版本`);
    assert.ok(rendered.includes("## 输出契约"));
  }
  const executor = renderManual(store.get("executor"));
  assert.match(executor, /只做被指派的那一个单元/);
  assert.match(executor, /## 验收清单/);
  const verifier = renderManual(store.get("verifier"));
  assert.match(verifier, /独立验收者/);
  assert.match(verifier, /必须且只能包含一个/);
  assert.match(verifier, /`pass` 必填/);
});
