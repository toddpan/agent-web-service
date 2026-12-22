#!/bin/bash
# install.sh — agent-web-service 一键安装（单后台服务 + 单 oneNat 隧道托管本机全部 CLI Agent）
#
# 一键安装（联网机器，需已装 Node >= 18 与 npm）:
#   curl -fsSL "$(npm view agent-web-service dist.tarball)" | tar -xzO package/scripts/install.sh | bash -s --
#
# 常用参数:
#   --engine auto|all|zcode[,claude-code][,codex][,pi][,opencode]   指定启用引擎（默认 auto 自动探测）
#   --server <URL>       指定 oneNat 服务端地址
#   --name <节点名>       指定在 oneNat / WorkBuddy 中显示的节点名称
#   --skip-login         安装后不提示立即绑定 oneNat
#   --uninstall          停止并移除后台服务（含清理旧版逐引擎常驻服务；数据目录保留）
#   --dry-run            只打印计划，不做改动
set -uo pipefail

ENGINE_IDS="zcode claude-code codex pi opencode"
pkg_of()   { case "$1" in zcode) echo "zcode-web-service";; claude-code) echo "claude-code-web-service";; codex) echo "codex-web-service";; pi) echo "pi-web-service";; opencode) echo "opencode-cli-web-service";; esac; }
label_of() { case "$1" in zcode) echo "com.zcode.webservice";; claude-code) echo "com.claude-code.webservice";; codex) echo "com.codex.webservice";; pi) echo "com.pi.webservice";; opencode) echo "com.opencode.webservice";; esac; }

ENGINE_MODE="auto"
PLUGIN_VERSION="latest"
SERVER_OPT=""
NAME_OPT=""
SKIP_LOGIN=0
UNINSTALL=0
DRY_RUN=0

usage() { sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 0; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --engine) ENGINE_MODE="${2:-auto}"; shift 2;;
    --plugin-version) PLUGIN_VERSION="${2:-latest}"; shift 2;;
    --server|-s) SERVER_OPT="${2:-}"; shift 2;;
    --name|-n) NAME_OPT="${2:-}"; shift 2;;
    --skip-login) SKIP_LOGIN=1; shift;;
    --uninstall) UNINSTALL=1; shift;;
    --dry-run) DRY_RUN=1; shift;;
    -h|--help) usage;;
    *) echo "未知参数: $1（-h 看用法）"; exit 1;;
  esac
done

say()  { echo "==> $*"; }
die()  { echo "✗ $*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "未找到 node，请先安装 Node.js >= 18"
command -v npm  >/dev/null 2>&1 || die "未找到 npm"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
[[ "$NODE_MAJOR" -ge 18 ]] || die "Node 版本过低（$(node -v)），需要 >= 18"

OS="$(uname -s)"
echo "agent-web-service 极简一键安装器"
echo "  系统: ${OS} | Node: $(node -v) | 模式: $([[ "$UNINSTALL" == "1" ]] && echo '卸载' || echo "单 Hub 服务 + 单 oneNat 隧道 (engine=${ENGINE_MODE})")"
echo

cleanup_legacy_services() {
  for id in $ENGINE_IDS; do
    label="$(label_of "$id")"
    pkg="$(pkg_of "$id")"
    if [[ "$OS" == "Darwin" && -f "${HOME}/Library/LaunchAgents/$label.plist" ]]; then
      say "停用旧版单引擎常驻服务: $label（已改由统一 Hub 托管）"
      launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
      rm -f "${HOME}/Library/LaunchAgents/$label.plist"
    elif [[ "$OS" == "Linux" && -f "${HOME}/.config/systemd/user/$pkg.service" ]]; then
      say "停用旧版单引擎常驻服务: $pkg.service（已改由统一 Hub 托管）"
      systemctl --user disable --now "$pkg.service" 2>/dev/null || true
      rm -f "${HOME}/.config/systemd/user/$pkg.service"
      systemctl --user daemon-reload 2>/dev/null || true
    fi
  done
}

if [[ "$DRY_RUN" == "1" ]]; then
  if [[ "$UNINSTALL" == "1" ]]; then
    echo "  [dry-run] 停止并移除统一 Hub 后台服务及旧版逐引擎服务"
  else
    echo "  [dry-run] npm install -g agent-web-service@${PLUGIN_VERSION}"
    echo "  [dry-run] 停用旧版逐引擎常驻服务（若存在）"
    echo "  [dry-run] agent-web-service setup --engine ${ENGINE_MODE}"
  fi
  exit 0
fi

if [[ "$UNINSTALL" == "1" ]]; then
  if command -v agent-web-service >/dev/null 2>&1; then
    agent-web-service setup --uninstall || true
  fi
  cleanup_legacy_services
  say "卸载完成（配置与历史数据保留在 ~/.agent-web-service）。"
  exit 0
fi

say "全局安装 agent-web-service@${PLUGIN_VERSION}（含全部 CLI 引擎插件）"
npm install -g "agent-web-service@${PLUGIN_VERSION}" || die "npm 全局安装失败"

cleanup_legacy_services

SETUP_ARGS=(setup --engine "$ENGINE_MODE")
[[ -n "$SERVER_OPT" ]] && SETUP_ARGS+=(--server "$SERVER_OPT")
[[ -n "$NAME_OPT" ]] && SETUP_ARGS+=(--name "$NAME_OPT")
[[ "$SKIP_LOGIN" == "1" ]] && SETUP_ARGS+=(--skip-login)

say "初始化统一 Hub 后台服务"
agent-web-service "${SETUP_ARGS[@]}"
