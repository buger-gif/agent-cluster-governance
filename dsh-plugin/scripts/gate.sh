#!/usr/bin/env bash
# gate.sh — 提交前门禁：语法 + 面板产物 + 技能卫生 + 复杂度棘轮 + 文档死链 + 单测 + 元数据（--quick 标记未跑隔离实例 e2e）。
set -euo pipefail

cd "$(dirname "$0")/.."

QUICK=0
for arg in "$@"; do
  case "$arg" in
    --quick) QUICK=1 ;;
    *) echo "用法：bash scripts/gate.sh [--quick]" >&2; exit 2 ;;
  esac
done

fail=0
step() { printf '\n== %s ==\n' "$1"; }

step "语法检查（宿主 ESM）"
node_bin="${NODE:-node}"
for f in lib/*.js scripts/*.js web/*.js; do
  if ! "$node_bin" --check "$f" 2>&1; then
    echo "✗ $f"
    fail=1
  fi
done
[ "$fail" -eq 0 ] && echo "✓ 全部通过"

step "面板产物一致性"
"$node_bin" scripts/build_client.js --check || fail=1

step "技能卫生（W79 自动闸门：版本链/术语/关键语义/体量预算）"
"$node_bin" scripts/check_skill_hygiene.js || fail=1

step "复杂度棘轮（基线只降不升）"
"$node_bin" scripts/check_complexity.mjs || fail=1

step "文档死链检查"
"$node_bin" scripts/check_docs_links.mjs || fail=1

step "单元测试"
"$node_bin" --test --test-concurrency=4 tests/*.test.js || fail=1

step "插件元数据"
"$node_bin" scripts/check_manifest.js || fail=1

if [ "$fail" -ne 0 ]; then
  echo -e "\n✗ 门禁未通过" >&2
  exit 1
fi
echo -e "\n✓ 门禁通过"
if [ "$QUICK" -eq 1 ]; then
  echo "（--quick：未跑真实 DSH 实例端到端，发布前另行手测）"
fi
exit 0
