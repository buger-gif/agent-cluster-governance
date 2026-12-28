# 只读 Quarantine 诊断与恢复 Runbook

> 适用：agent-cluster 0.1.x，存储契约 v3（`docs/specs/contracts/storage-v3.md` §8–§9）、`dsh-plugin/lib/commit-writer.js`。
> 症状：面板实例信息只读；写操作返回 423；启动日志出现 `read-only（<code>）`；`instances/<id>/quarantine.json` 存在。
> 一句话原则：**先只读诊断、再决定修或新建；绝不 append / 手改 / 删除账本，绝不删 `stateDir`。**

## 0. 责任边界

| 角色 | 可以做 | 不可以做 |
| --- | --- | --- |
| 值班 agent | 读日志、读 marker、跑只读诊断、整理导出证据、报告判据 | 停写者以外的修复、改账本/对象、删目录、替人类决定新实例 |
| 人类值守者 | 停宿主、备份、恢复对象字节、决定新建实例、执行导出 | 在宿主运行中修改实例目录；用“清空账本”掩盖坏链 |
| 插件 | 进入只读、拒绝写入、恢复成功后自动归档 marker | 自动修链、自动删对象、自动清 quarantine |

## 1. 保护现场（先读，不动）

1. 诊断阶段可以保留宿主运行；**任何修复前必须停宿主**（释放 `writer.lock`）。不要手工删除 `writer.lock`；陈旧锁由 `init()` 按 pid 存活判定接管，损坏锁会拒绝接管（`lock_corrupt`），交维护者。
2. 不要运行 `CommitWriter.init()` 做“试探”——`init()` 会取写者锁并可能写 `state.json`，不是只读动作。用第 2 节脚本。
3. 收集启动日志：

```bash
grep -nE 'read-only|quarantine|ledger_(unreadable|corrupt|chain_invalid)|missing_object|object_hash_mismatch' \
  ~/.dsh/logs/startup-*.log | tail -40
```

预期至少一行：`instance <id> read-only（<code>）：写操作已禁用` 或 `instance <id> read-only：<code>（写接口已拒绝）`。把 `<code>` 记入工单。

## 2. 只读诊断（不取锁、不改文件）

把 Runbook《storage-migration.md》第 2.4 节脚本原样执行，显式指定实例：

```bash
cd <仓库绝对路径>/dsh-plugin
STATE_DIR="${DSH_HOME:-$HOME/.dsh}/storages/agent-cluster" INSTANCE_ID="<实例 id>" \
  node --input-type=module <<'JS'
import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve, sep } from "node:path";
import { verifyChain } from "./lib/ledger.js";

const dir = process.env.STATE_DIR;
const instanceId = process.env.INSTANCE_ID || "default";
const instanceDir = join(dir, "instances", instanceId);
const ledgerPath = join(instanceDir, "ledger.jsonl");
const statePath = join(instanceDir, "state.json");
const lines = readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean);
const entries = lines.map((line, i) => {
  try { return JSON.parse(line); } catch { throw new Error(`ledger 第 ${i + 1} 行不是 JSON`); }
});
const chain = verifyChain(entries);
const failures = [];
const root = resolve(instanceDir);
let checked = 0;
for (const entry of entries) {
  for (const object of entry?.payload?.objects || []) {
    if (!object || typeof object.path !== "string") continue;
    checked += 1;
    const target = resolve(instanceDir, object.path);
    if (!target.startsWith(root + sep)) { failures.push({ seq: entry.seq, path: object.path, reason: "unsafe_path" }); continue; }
    if (!existsSync(target)) { failures.push({ seq: entry.seq, path: object.path, reason: "missing" }); continue; }
    const bytes = readFileSync(target);
    if (bytes.length !== object.bytes) failures.push({ seq: entry.seq, path: object.path, reason: "bytes_mismatch", expected: object.bytes, actual: bytes.length });
    if (createHash("sha256").update(bytes).digest("hex") !== object.hash) failures.push({ seq: entry.seq, path: object.path, reason: "hash_mismatch" });
  }
}
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : null;
const ok = chain.ok && failures.length === 0;
console.log(JSON.stringify({
  ok, instanceId, instanceDir, entries: entries.length,
  chain: chain.ok ? { ok: true, head: chain.head } : { ok: false, index: chain.index, reason: chain.reason },
  state: state ? { head: state.head ?? null, seq: state.seq ?? null, campaigns: Object.keys(state.campaigns || {}).length } : null,
  headMatches: Boolean(state && chain.ok && state.head === chain.head && state.seq === entries.length),
  objects: { checked, failures },
}, null, 2));
process.exit(ok ? 0 : 1);
JS
```

判读：`chain.ok:false` → 看 `index`/`reason`（`prevHash mismatch`、`hash mismatch`、`seq n != m`），这是不可自动修的坏链；`objects.failures[]` → 看 `seq`/`path`/`reason`（`missing`、`bytes_mismatch`、`hash_mismatch`、`unsafe_path`）。`ok:true` 但面板仍写拒绝，先区分 quarantine 与插件未就绪（`instance_not_ready`/`instance_initializing`/`plugin_disposed`）；后者看 `~/.dsh/logs` 的 init 错误，不要动状态目录。

## 3. 读 marker（唯一权威原因）

```bash
INST="${DSH_HOME:-$HOME/.dsh}/storages/agent-cluster/instances/<实例 id>"
jq '{version,instanceId,code,reason,at,head,seq,details}' "$INST/quarantine.json"
ls -l "$INST"/quarantine*.json 2>/dev/null
```

预期：`quarantine.json` 含 `code`、`reason`、`at`、`head`、`seq`、`details`（可能含 `failures`/`index`/`line`）。`quarantine.resolved-<ms>.json` 只会在**恢复成功后**出现，出现即说明上一次已解除、当前 marker 可能是新的。

## 4. 原因判定与处置

| `code` | 含义 | 处置 |
| --- | --- | --- |
| `ledger_unreadable` | 文件不可读（权限/IO/被替换） | 先修文件系统/权限；内容未知时按坏链处理 |
| `ledger_corrupt` | 中段 JSON 损坏、空行或非对象 | **不可修**；有备份→整实例回退；无备份→导出后新建实例 |
| `ledger_chain_invalid` | `seq`/`prevHash`/`hash` 不符 | **不可修**；同上，禁止 append 或改 hash |
| `missing_object` | 账本引用的对象缺失 | 有原始字节备份→按第 5 节恢复；无备份→新建实例 |
| `object_hash_mismatch` | 对象字节与登记 hash 不符 | 有原始备份→覆盖恢复；无备份→新建实例 |
| `object_conflict` | 同路径写入不同内容 | 确认哪份是权威；恢复权威字节并保持账本引用不变；否则新建 |
| `ledger_write_failed` | append 失败且无法回滚 | 重启后尾部半条会被截断；仍坏链则按 `ledger_corrupt` |
| `state_corrupt` | `state.json` 不可读 | **不是 quarantine**：`init()` 会先备份为 `state.corrupt-<ms>.json` 再从 ledger 重建；重启即可 |
| 投影文件缺失/不符（revision、result） | 账本链正常但打开 campaign 缺文件或文件 hash 不符 | 按第 5 节从备份恢复该文件；无备份→新建实例，禁止手写 JSON |

补充：只有“最后一次 append 写了一半”的尾部允许自动截断；中段损坏一律 quarantine。`state.json` 的 `head`/`seq` 与账本不一致属于投影问题，`init()` 可重建，不要因此判账本坏。

## 5. 可修复：恢复对象字节（唯一允许的写操作）

适用 `missing_object` / `object_hash_mismatch` / `object_conflict`，且**有可核验的原始字节**。

1. 停宿主，确认无活动写者：

```bash
INST="${DSH_HOME:-$HOME/.dsh}/storages/agent-cluster/instances/<实例 id>"
test ! -e "$INST/writer.lock" && echo "no writer.lock" || echo "STOP: 先正常停宿主"
```

2. 备份整个实例目录（证据，不要删）：

```bash
cp -a "$INST" "${INST}.before-repair-$(date +%Y%m%d-%H%M%S)"
```

3. 从已知良好备份恢复对象文件。对象路径以 marker/诊断里的 `path` 为准（相对实例目录）：

```bash
OBJ="<object.path>"   # 例：blobs/sha256/<sha256>.json
mkdir -p "$INST/$(dirname "$OBJ")"
cp "<备份目录>/<实例 id>/$OBJ" "$INST/$OBJ"
```

4. 再跑第 2 节诊断：必须 `ok:true`、`objects.failures:[]`、`headMatches:true`。不一致就停，不要继续重启。

5. 启动宿主。预期日志：

```text
[commit-writer] <实例 id> 账本已恢复，旧 quarantine marker 归档到 <instanceDir>/quarantine.resolved-<ms>.json
```

并出现 `quarantine.resolved-*.json`、`quarantine.json` 消失。写操作恢复（面板可开一个 S1 冒烟 campaign）。

若启动后仍是只读：读新的 `quarantine.json`（可能是另一条损坏），**不要**反复重启或手工改名 marker；按本表重新判定。
## 6. 导出证据（修复前/新建实例前）

优先用监工会话工具（只读；quarantine 下通常仍可用）：

```text
cluster_export id=<campaign id> dir=<绝对目录> includeContent=<true|false>
```

预期：返回「已导出 campaign <id> → <dir>」与计数；默认不含节点正文，需要正文才置 `includeContent=true`。

- 若返回 `501 export_unimplemented`：说明当前版本引擎未实现导出（**不要伪造成功**）。停宿主后做文件级只读复制：

```bash
cp -a "$INST" "<证据目录>/instance-<实例 id>-$(date +%Y%m%d-%H%M%S)"
wc -l "$INST/ledger.jsonl"
jq '{head,seq,campaigns:(.campaigns|length)}' "$INST/state.json"
```

- 导出目标含敏感内容时按仓库红线脱敏；不要把 token/会话正文/真实账单写进工单。
## 7. 只能新建实例的判据

满足任一条即**不要修**，保留现场、导出后新建：

1. `ledger_corrupt` / `ledger_chain_invalid` / `ledger_unreadable` 且无“损坏前”的整实例备份。
2. `missing_object` / `object_hash_mismatch` 且找不到可核验的原始字节。
3. 任何需要改 `ledger.jsonl`、改 hash、删条目、重排 seq 才能“修复”的方案。
4. 按第 5 节恢复后仍 quarantine、同一实例反复 quarantine，或操作者无法独立完成诊断与字节核验。

新建实例（同一 `stateDir`，不碰旧实例）：

```bash
TS=$(date +%Y%m%d-%H%M%S)
DSH_AGENT_CLUSTER_INSTANCE="recovered-$TS" \
  ~/.dsh/runtime/node_modules/.bin/dsh --profile <profile> web --port 0 --no-open
```

预期：新实例目录 `instances/recovered-<TS>/` 从空账本开始；旧实例与 `quarantine.json` 原样保留；面板实例信息显示新 id。**旧 campaign 不会出现在新实例**，这是隔离的预期，不是数据丢失——旧数据仍在旧实例目录/备份中。

禁止：把旧实例目录清空后复用同 id、复制 `instances/` 覆盖、删除 `migrations/` 标记来“重置”。

## 8. 恢复后验收

- [ ] `quarantine.json` 已消失，`quarantine.resolved-<ms>.json` 存在
- [ ] 诊断 `ok:true`、`headMatches:true`、`objects.failures:[]`
- [ ] 面板可写：S1 冒烟 campaign 完成，账本新增条目
- [ ] 历史 campaign 数与 `state.json` 的 `campaigns` 一致
- [ ] 备份/旧实例目录仍在，未删除任何证据
- [ ] 工单记录了 code、reason、恢复对象清单、操作者与时间

## 9. 禁止清单（红线）
1. 禁止 append、截断、重写、手工编辑 `ledger.jsonl`（尾部半条由 `init()` 自动截断是唯一例外）。
2. 禁止改写对象文件的 hash/字节去“匹配”账本，或改账本 hash 去“匹配”对象。
3. 禁止删除 `stateDir`、`instances/<id>`、`quarantine.json`、`writer.lock` 来绕过只读。
4. 禁止在宿主运行、锁未释放时修改实例目录；禁止用“再启动一次看看”替代诊断（每次重启都会留下新 marker）。

## 10. 责任边界

Quarantine 是 fail-closed 的安全状态，不是故障噪音。人类值守者决定“修/新建/回滚”；agent 只做只读诊断、证据整理与导出。任何需要改账本或对象字节的动作，必须有可核验备份并记录在案；否则停止并升级。
