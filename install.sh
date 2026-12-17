#!/usr/bin/env bash
# 安装 local-vps-monitor 与 local-workbuddy 到 DSH 的 web profile。
# 用法：bash install.sh
# 环境变量：
#   DSH_HOME        默认 $HOME/.dsh
#   DSH_PROFILE     默认 web
#   DSH_INSTALL_DIR 可选，DSH 包目录（默认由 dsh 可执行文件推断）
set -Eeuo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
DSH_PROFILE="${DSH_PROFILE:-web}"
DSH_BIN="${DSH_BIN:-dsh}"

say() { printf '%s\n' "$*"; }
die() { printf '[install] 失败：%s\n' "$*" >&2; exit 1; }

command -v "$DSH_BIN" >/dev/null 2>&1 || die "找不到 dsh，请先在 DSH Go 中启动过一次基础环境"
for name in local-vps-monitor local-workbuddy; do
  [ -f "$HERE/plugins/$name/package.json" ] || die "缺少 plugins/$name/package.json"
  [ -f "$HERE/plugins/$name/lib/index.js" ] || die "缺少 plugins/$name/lib/index.js"
done

# 宿主运行时 node_modules：供插件解析 @deepseek-ai/* 等宿主包。
resolve_host_node_modules() {
  local cand=""
  if [ -n "${DSH_INSTALL_DIR:-}" ]; then
    cand="$(cd "$DSH_INSTALL_DIR/../.." 2>/dev/null && pwd || true)"
  fi
  if [ -z "$cand" ] || [ ! -d "$cand" ]; then
    local bin real
    bin="$(command -v "$DSH_BIN" 2>/dev/null || true)"
    if [ -n "$bin" ]; then
      real="$(readlink -f "$bin" 2>/dev/null || printf '%s' "$bin")"
      cand="$(cd "$(dirname "$real")/../../../.." 2>/dev/null && pwd || true)"
    fi
  fi
  if [ -z "$cand" ] || [ ! -d "$cand" ]; then
    cand="/opt/dsh/node_modules"
  fi
  [ -d "$cand" ] || die "找不到宿主 node_modules（可设置 DSH_INSTALL_DIR）"
  printf '%s' "$cand"
}

HOST_NM="$(resolve_host_node_modules)"
say "[install] DSH_HOME=$DSH_HOME profile=$DSH_PROFILE"
say "[install] host node_modules=$HOST_NM"

# 1. 以 link 方式安装两个插件到 profile；dsh plugin 会同时写入 bundles。
for name in local-vps-monitor local-workbuddy; do
  say "[install] 安装 $name ..."
  DSH_HOME="$DSH_HOME" "$DSH_BIN" plugin --profile "$DSH_PROFILE" add "$HERE/plugins/$name"
done

# 2. 为 local-workbuddy 建立宿主依赖链接（仓库目录 + 实际安装目录）。
link_host_modules() {
  local dir="$1"
  [ -d "$dir" ] || return 0
  if [ -L "$dir/node_modules" ] || [ ! -e "$dir/node_modules" ]; then
    ln -sfn "$HOST_NM" "$dir/node_modules"
  else
    say "[install] 保留已有目录 $dir/node_modules（未替换）"
  fi
}
link_host_modules "$HERE/plugins/local-workbuddy"

PROFILE_DIR="$DSH_HOME/profiles/$DSH_PROFILE"
for name in local-vps-monitor local-workbuddy; do
  installed="$(readlink -f "$PROFILE_DIR/node_modules/$name" 2>/dev/null || true)"
  if [ -n "$installed" ] && [ -d "$installed" ] && [ "$installed" != "$HERE/plugins/$name" ]; then
    link_host_modules "$installed"
  fi
done

# 3. 校验配置能够展开（不启动引擎、不碰现有会话）。
if DSH_HOME="$DSH_HOME" "$DSH_BIN" --profile "$DSH_PROFILE" --dump-config >/dev/null 2>&1; then
  say "[install] 配置检查通过"
else
  say "[install] 警告：--dump-config 未通过，请检查 profile 配置"
fi

say "[install] 完成。若引擎已在运行，请在 DSH Go → 对话列表 → 底部「本机引擎」→ 重启。"
