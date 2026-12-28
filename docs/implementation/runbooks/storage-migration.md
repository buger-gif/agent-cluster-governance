# 存储迁移 Runbook：v1 根目录 → v3 实例目录

> 适用：agent-cluster 0.1.x，存储契约 v3（`docs/specs/contracts/storage-v3.md`、`docs/specs/contracts/engine-runtime-v3.md`）。
> 实现：`dsh-plugin/lib/migrations.js`（`migrateLegacyState`）、`dsh-plugin/lib/commit-writer.js`（单写者、链校验、quarantine）、`dsh-plugin/lib/engine.js`（`init()` 内自动迁移）。
> 一句话原则：**复制不搬移、先校验后切换、失败只读、禁止删 `stateDir` / 手改 `ledger.jsonl`。**

## 0. 责任边界
| 角色 | 可以做 | 不可以做 |
| --- | --- | --- |
| 人类值守者 | 停宿主、备份、跑迁移与只读诊断、按判据启用新实例 | 在插件运行中改状态文件；跳步强写 |
| 值班 agent | 只读诊断、导出 campaign、把证据与判据交回人类 | 执行迁移写操作、删目录、修账本、替人类决定切换 |
| 插件 | `init()` 内幂等迁移；失败 fail-closed；不删旧文件、不自动修链 | 自动改名/删除旧根；在只读 quarantine 下继续写 |

## 1. 目录与不变量
```text
<stateDir>/                              # 默认 ~/.dsh/storages/agent-cluster
├── ledger.jsonl  state.json  campaigns/ # v1 旧根：迁移后原样保留，只读证据
├── blobs/  models.json  manuals/        # 旧根可选内容
├── instances/<instanceId>/              # v3 单实例
│   ├── ledger.jsonl                     # 只追加 hash 链，seq 从 1 递增
│   ├── state.json                       # 投影索引：version 3 + head + seq + campaigns
│   ├── writer.lock                      # 同一实例只允许一个写者
│   ├── campaigns/<id>.json  campaigns/<id>/{revisions/<er_*>,results/<nodeId>/<attemptId>}.json
│   └── blobs/sha256/<sha256>.json  quarantine.json
├── shared/models.json  shared/manuals/  # 多实例共享
└── migrations/legacy-v1.{done,failed}.json
```

- 迁移只处理 `legacy-v1`：旧根 → `instances/default/`（固定实例 id `default`），`models.json`/`manuals/` → `shared/`；`instanceId` 不由迁移决定。
- 迁移成功写 `migrations/legacy-v1.done.json`，重复调用返回 `already_migrated`；失败写 `legacy-v1.failed.json`，旧根与目标目录都不落半成品。
- 迁移前后都必须满足：`verifyChain(ledger)` 通过；`state.head === ledger.head` 且 `state.seq === ledger 条数`；对象引用可解析、字节数与 sha256 一致。

## 2. 迁移前（全满足才继续）

1. 关闭所有加载该插件的 DSH 宿主（Web GUI / `dsh web` 进程）。右栏面板打不开即已停。
2. 确认没有活动写者（有锁时不要手工删锁，先正常启停一次）：

```bash
STATE_DIR="${DSH_HOME:-$HOME/.dsh}/storages/agent-cluster"
test ! -e "$STATE_DIR/instances/default/writer.lock" && echo "no writer.lock" \
  || echo "STOP: writer.lock 仍在，先确认宿主已退出"
```

3. 记录迁移前基线（写进变更单，迁移后逐项对账）：

```bash
STATE_DIR="${DSH_HOME:-$HOME/.dsh}/storages/agent-cluster"
jq '{version,instanceId,head,seq,campaigns:(.campaigns|length)}' "$STATE_DIR/state.json"
wc -l "$STATE_DIR/ledger.jsonl"
ls "$STATE_DIR/campaigns" 2>/dev/null | wc -l
```

预期：命令成功；记下 `seq`（= `ledger.jsonl` 行数）、`campaigns` 与文件数；`head` 取账本最后一行 `.hash`（v1 的 `state.json` 可能没有 `head`/`seq`，jq 显示 null 属正常）。任一项读不出即 **STOP**，先按 Runbook 4 诊断，不要迁移。

4. 只读诊断（不取锁、不改任何文件；在仓库 `dsh-plugin/` 下执行）：

迁移前诊断**旧根**，迁移后诊断实例，二者用同一个脚本、只换目录：

```bash
cd <仓库绝对路径>/dsh-plugin
STATE_DIR="$STATE_DIR" INSTANCE_DIR="$STATE_DIR" node --input-type=module <<'JS'
import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve, sep } from "node:path";
import { verifyChain } from "./lib/ledger.js";

const dir = process.env.STATE_DIR;
const instanceId = process.env.INSTANCE_ID || "default";
const instanceDir = process.env.INSTANCE_DIR || join(dir, "instances", instanceId);
const ledgerPath = join(instanceDir, "ledger.jsonl");
const statePath = join(instanceDir, "state.json");
if (!existsSync(ledgerPath)) {
  console.log(JSON.stringify({ ok: true, reason: "no_ledger", instanceDir }, null, 2));
  process.exit(0);
}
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

迁移后去掉 `INSTANCE_DIR`（默认 `instances/<INSTANCE_ID>`）。迁移前预期 `"ok": true`、`"objects.failures": []`（旧 state 无 `head`/`seq`，`headMatches:false` 正常）；迁移后预期再加 `"headMatches": true`。`ok:false` 或退出码 1 → **STOP**，转 Runbook 4。

5. 备份（迁移不改旧根，但备份是回滚与对账的唯一依据）：

```bash
STATE_DIR="${DSH_HOME:-$HOME/.dsh}/storages/agent-cluster"
BK="${STATE_DIR}.bak-$(date +%Y%m%d-%H%M%S)"
cp -a "$STATE_DIR" "$BK"
echo "backup: $BK"
```

预期：`backup: <stateDir>.bak-<时间戳>`；`du -sh "$BK"` 与源目录相当。备份失败即 **STOP**。

## 3. 执行迁移

迁移幂等；可在宿主启动时自动发生，也可手工先跑一遍。

```bash
cd <仓库绝对路径>/dsh-plugin
STATE_DIR="${DSH_HOME:-$HOME/.dsh}/storages/agent-cluster" node --input-type=module <<'JS'
import { migrateLegacyState } from "./lib/migrations.js";
const result = await migrateLegacyState({ stateDir: process.env.STATE_DIR });
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
JS
```

预期（首次迁移）：`"ok": true`、`"migrated": true`、`"reason": null`、`instanceDir` 指向 `instances/default`，`counts` 与迁移前基线一致，`seq`/`head` 等于旧账本链头。再次执行返回 `"alreadyMigrated": true`、`"reason": "already_migrated"`，属正常。

失败时退出码 1，输出 `ok:false` 与 `reason`（见第 6 节）。若宿主随后启动且迁移仍未修好，`init()` 以 `migration_blocked`（status 409）失败，面板显示实例未就绪，写接口返回 503/`instance_not_ready`。

## 4. 迁移后对账（全部通过才算完成）

```bash
STATE_DIR="${DSH_HOME:-$HOME/.dsh}/storages/agent-cluster"
INST=instances/default
jq '{version,instanceId,head,seq,campaigns:(.campaigns|length)}' "$STATE_DIR/$INST/state.json"
wc -l "$STATE_DIR/$INST/ledger.jsonl"
ls "$STATE_DIR/$INST/campaigns"/*.json 2>/dev/null | wc -l
jq '{ok,seq,head,counts}' "$STATE_DIR/migrations/legacy-v1.done.json"
```

- `version` 为 3、`instanceId` 为 `default`；`seq`/`campaigns` 与基线一致，`ledger.jsonl` 行数 = `seq`，campaign 快照数 = `campaigns`。
- `done.json.head` = 新 `state.head` = 诊断 `chain.head`；`done.json.counts` 与 `state`/目录计数逐项相等。
- 抽查一条证据：打开一个 campaign 的 `campaigns/<id>/revisions/` 与 `results/`，条目数与 `done.json.counts.revisions/results` 同量级；节点结果 hash 与账本 `payload.objects` 可对上。
- 面板验收：重新打开宿主 → 右栏「集群治理」→ 资源区实例信息可读（绑定实例行显示同源路由，实例 id 以诊断脚本为准）；历史 campaign 数量与迁移前一致；`cluster_observe` 能看到旧 campaign。**只读查看，不要此时开新任务。**
- 再跑一次第 2.4 节诊断，输出 `ok:true`、`headMatches:true`。

任一项不一致 → **STOP**，保留现场，按第 6/7 节处置；不要开始新 campaign 掩盖差异。
## 5. 多 profile / 多实例

- 不同 profile 共用同一 `stateDir` 时，迁移只发生一次（`default`），其余 profile 直接读 v3；不要为每个 profile 复制 `instances/`。
- 需要隔离验证时用实例 id 而不是复制目录：`DSH_AGENT_CLUSTER_INSTANCE=verify-<ts>` 启动，写入 `instances/verify-<ts>/`，与 `default` 互不影响；自定义实例从空账本开始，不继承历史（需要历史继续用 `default`）。
- 同一 `instanceId` 只允许一个宿主；第二个宿主会因 `writer.lock` 失败，不要手工删锁。
## 6. 失败处置

| `reason` | 含义 | 处置 |
| --- | --- | --- |
| `state_dir_missing` / `no_legacy` | 没有可迁移数据 | 正常，直接启动 |
| `already_migrated` | 已完成 | 正常，继续对账 |
| `destination_not_empty` | 目标实例已有不认识的内容 | 保留现场；把目标目录改名归档，重跑迁移；**不要删旧根** |
| `shared_conflict` | `shared/` 与旧 `models/manuals` 冲突 | 人工比对后归档冲突方，再重跑 |
| `legacy_ledger_unreadable/corrupt/chain_invalid` | 旧账本坏 | 不迁移，转 Runbook 4 只读诊断；只读导出后由人类决定 |
| `legacy_state_corrupt` / `legacy_campaign_*` / `legacy_revision_*` / `legacy_result_*` / `legacy_blob_*` | 旧数据不完整 | 同上；不要手改 JSON 后重试 |
| `legacy_id_invalid` | campaign/node id 不合规 | 记录 id，交维护者；不要改名旧文件 |
| `marker_write_failed` | 迁移已完成但完成标记写失败 | 插件按可用处理；重跑一次补写标记并核对 |
| `migration_marker_corrupt` | `done.json` 不可读 | 保留文件，交维护者；不要删标记假装完成 |

失败标记与 marker 都只是证据：**不要** 用空账本覆盖 `instances/default`，**不要** 删除 `stateDir`。
## 7. 回滚

回滚只回退“插件看到的布局”，不改变旧根内容：

1. 停宿主，确认无 `writer.lock`。
2. 备份迁移后产生的新数据（可能包含迁移后新写入的 campaign）：
   `mv "$STATE_DIR/instances/default" "$STATE_DIR/instances/default.rolledback-$(date +%Y%m%d-%H%M%S)"`
3. 归档完成标记，让下次启动重新迁移：
   `mv "$STATE_DIR/migrations/legacy-v1.done.json" "$STATE_DIR/migrations/legacy-v1.done.$(date +%Y%m%d-%H%M%S).json"`
4. 重启宿主，走第 3 节迁移；对账通过后恢复使用。
5. 若要回退到旧版插件，按 Runbook 2 回退 bundle/commit；旧版只读旧根，**看不到** `instances/` 内的新数据，回退前先导出。
注意：回滚会丢弃“迁移后新写入但未导出”的数据；先导出（`cluster_export`；若返回 501 则停宿主后 `cp -a` 实例目录，见 Runbook 4 第 6 节）再回滚。
## 8. 验收清单（全部打勾才关单）

- [ ] 迁移前基线与备份路径已记录
- [ ] 迁移后只读诊断 `ok:true`、`headMatches:true`、退出码 0
- [ ] `done.json` 存在且 `counts` 与基线一致
- [ ] 新 `state.json` version 3、`seq`/`campaigns`/`head` 对账通过
- [ ] campaign 列表与面板历史数量一致
- [ ] 抽查 1 个 campaign 的 revision/result 与账本 hash 对得上
- [ ] 旧根与备份仍在，未删除任何文件

> 责任边界：迁移是**人类值守者**的发布动作，不是 agent 的日常操作。agent 只做只读诊断与证据整理；是否迁移/回滚/启用新实例由人类决定。任何改账本、改链、删目录的“修复”都超出本 Runbook，停止并升级。
