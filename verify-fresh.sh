#!/usr/bin/env bash
# 在隔离的临时 DSH_HOME 中模拟新机安装并验证两个插件。
# 用法：bash verify-fresh.sh
# 环境变量：
#   CHECKER       dsh-go-plugin 检查器路径（可选）
#   VERIFY_BOOT=1 额外启动隔离引擎做真实加载验证（默认 0）
#   VERIFY_PORT   启动验证端口（默认 3299）
set -Eeuo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/dsh-local-plugins-verify.XXXXXX")"
cleanup() {
  if [ -n "${BOOT_PID:-}" ] && kill -0 "$BOOT_PID" 2>/dev/null; then
    kill "$BOOT_PID" 2>/dev/null || true
    wait "$BOOT_PID" 2>/dev/null || true
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT

export DSH_HOME="$TMP/dsh-home"
export DSH_PROFILE="${DSH_PROFILE:-web}"
say() { printf '%s\n' "$*"; }
fail() { printf '[verify] FAIL: %s\n' "$*" >&2; exit 1; }

say "== 1/5 隔离环境安装（DSH_HOME=$DSH_HOME）"
bash "$HERE/install.sh" >"$TMP/install.log" 2>&1 || { cat "$TMP/install.log" >&2; fail "install.sh 执行失败"; }
tail -n 4 "$TMP/install.log"

PROFILE_DIR="$DSH_HOME/profiles/$DSH_PROFILE"
say "== 2/5 检查 profile 依赖与 bundles"
node - "$PROFILE_DIR/package.json" <<'NODE'
const fs = require('node:fs')
const file = process.argv[2]
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
const names = ['local-vps-monitor', 'local-workbuddy']
const bundles = pkg?.dsh?.profile?.bundles ?? []
for (const n of names) {
  if (!pkg.dependencies?.[n]) throw new Error(`dependencies 缺少 ${n}`)
  if (!bundles.includes(n)) throw new Error(`bundles 缺少 ${n}`)
}
console.log('profile manifest OK:', names.join(', '))
NODE

say "== 3/5 检查两个插件可被 Node 加载"
for name in local-vps-monitor local-workbuddy; do
  pkg_dir="$PROFILE_DIR/node_modules/$name"
  [ -d "$pkg_dir" ] || fail "未找到已安装目录 $pkg_dir"
  node --input-type=module - "$pkg_dir" <<'NODE'
import { pathToFileURL } from 'node:url'
const dir = process.argv[2]
const mod = await import(pathToFileURL(`${dir}/lib/index.js`).href)
if (typeof mod.apply !== 'function') throw new Error('缺少 apply 导出')
if (typeof mod.name !== 'string' || mod.name.length === 0) throw new Error('缺少 name 导出')
console.log('import OK:', mod.name)
NODE
done

say "== 4/5 dsh --dump-config 展开检查"
DSH_HOME="$DSH_HOME" dsh --profile "$DSH_PROFILE" --dump-config >"$TMP/dump-config.yml"
grep -q -- '- id: local-vps-monitor' "$TMP/dump-config.yml" || fail "dump-config 缺少 local-vps-monitor"
grep -q -- '- id: local-workbuddy' "$TMP/dump-config.yml" || fail "dump-config 缺少 local-workbuddy"
say "dump-config OK"

say "== 5/5 原生插件检查器"
CHECKER="${CHECKER:-$HOME/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs}"
if [ -f "$CHECKER" ]; then
  for name in local-vps-monitor local-workbuddy; do
    node "$CHECKER" "$PROFILE_DIR/node_modules/$name" --load >"$TMP/check-$name.log" 2>&1 \
      || { cat "$TMP/check-$name.log" >&2; fail "$name 未通过检查器"; }
    if grep -q '错误' "$TMP/check-$name.log"; then
      cat "$TMP/check-$name.log" >&2
      fail "$name 检查器报告错误"
    fi
    head -n 3 "$TMP/check-$name.log"
  done
else
  say "未找到检查器（$CHECKER），跳过"
fi

if [ "${VERIFY_BOOT:-0}" = "1" ]; then
  PORT="${VERIFY_PORT:-3299}"
  say "== 额外：隔离引擎启动验证（端口 $PORT）"
  DSH_HOME="$DSH_HOME" dsh --profile "$DSH_PROFILE" --host 127.0.0.1 --port "$PORT" --no-open >"$TMP/boot.log" 2>&1 &
  BOOT_PID=$!
  ok=0
  for _ in $(seq 1 40); do
    if node -e "fetch('http://127.0.0.1:$PORT/').then(r=>process.exit(0)).catch(()=>process.exit(1))"; then ok=1; break; fi
    if ! kill -0 "$BOOT_PID" 2>/dev/null; then break; fi
    sleep 0.5
  done
  if [ "$ok" != "1" ]; then
    cat "$TMP/boot.log" >&2
    fail "隔离引擎未在端口 $PORT 上启动"
  fi
  sleep 1
  if grep -qE 'ERR_MODULE_NOT_FOUND|Cannot find package|Error: ' "$TMP/boot.log"; then
    cat "$TMP/boot.log" >&2
    fail "隔离引擎启动日志存在错误"
  fi
  say "隔离引擎 HTTP 可达，日志无模块错误"
fi

say "[verify] 全部通过"
