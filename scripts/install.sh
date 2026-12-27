#!/bin/bash
# agent-web-service 一键安装脚本
# 核心功能：自动补齐 Node.js → 安装并启动统一 Web Service（把 PI/Claude Code/Codex/OpenCode/ZCode 暴露为 HTTP+SSE API，无需 oneNat 即可使用）
# 可选功能：传入 --login 或安装后随时运行 `agent-web-service login`，用 1 条 oneNat 隧道把本地 API 映射到外网
#
# 一键安装（macOS / Linux / WSL2）：
#   curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash
#
# 带参数示例：
#   curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --engine claude-code,codex,pi,antigravity
#   curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --login
#   curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --login --server https://natpass.yikaihui.com --name MyMac
#   curl -fsSL https://raw.githubusercontent.com/toddpan/agent-web-service/main/scripts/install.sh | bash -s -- --uninstall
#
# 常用选项：
#   --engine auto|all|zcode[,claude-code][,codex][,pi][,opencode][,antigravity]   指定启用引擎（默认 auto 自动探测）
#   --version <ver>      指定安装版本（默认 latest）
#   --login              安装完成后顺便绑定 oneNat（把本地 API 映射到外网；默认不绑定，纯本地开箱即用）
#   --server <URL>       配合 --login 指定 oneNat 服务端地址（默认 https://natpass.yikaihui.com）
#   --name <节点名>       配合 --login 指定节点显示名（默认本机主机名）
#   --registry <URL>     指定 npm 镜像源（例如 https://registry.npmmirror.com）
#   --uninstall          停止并移除后台服务（数据目录保留）
#   --dry-run            仅预览执行计划，不做实际修改
#   -h, --help           显示帮助

set -euo pipefail

# ---------- 颜色与输出 ----------
if [[ -t 1 ]]; then
  C_RESET='\033[0m'; C_BOLD='\033[1m'; C_DIM='\033[2m'
  C_CYAN='\033[36m'; C_GREEN='\033[32m'; C_YELLOW='\033[33m'; C_RED='\033[31m'
else
  C_RESET=''; C_BOLD=''; C_DIM=''; C_CYAN=''; C_GREEN=''; C_YELLOW=''; C_RED=''
fi

step() { printf "\n${C_BOLD}${C_CYAN}==> %s${C_RESET}\n" "$*"; }
ok()   { printf "${C_GREEN}✓${C_RESET} %s\n" "$*"; }
warn() { printf "${C_YELLOW}⚠${C_RESET} %s\n" "$*" >&2; }
die()  { printf "${C_RED}✗ %s${C_RESET}\n" "$*" >&2; exit 1; }

# ---------- 引擎元信息（用于清理旧版逐引擎常驻服务） ----------
LEGACY_ENGINE_IDS="zcode claude-code codex pi opencode antigravity"
pkg_of()   { case "$1" in zcode) echo "zcode-web-service";; claude-code) echo "claude-code-web-service";; codex) echo "codex-web-service";; pi) echo "pi-web-service";; opencode) echo "opencode-cli-web-service";; antigravity) echo "antigravity-web-service";; esac; }
label_of() { case "$1" in zcode) echo "com.zcode.webservice";; claude-code) echo "com.claude-code.webservice";; codex) echo "com.codex.webservice";; pi) echo "com.pi.webservice";; opencode) echo "com.opencode.webservice";; antigravity) echo "com.antigravity.webservice";; esac; }

# ---------- 参数解析 ----------
ENGINE_MODE="auto"
PKG_VERSION="${AGENT_WS_VERSION:-latest}"
SERVER_OPT="${ONENAT_RELAY_URL:-}"
NAME_OPT=""
NPM_REGISTRY="${NPM_REGISTRY:-}"
SKIP_LOGIN=0
WITH_LOGIN=0
UNINSTALL=0
DRY_RUN=0

usage() {
  sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'
  exit 0
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --engine)         ENGINE_MODE="${2:-auto}"; shift 2 ;;
    --engine=*)       ENGINE_MODE="${1#*=}"; shift ;;
    --version|--plugin-version) PKG_VERSION="${2:-latest}"; shift 2 ;;
    --version=*)      PKG_VERSION="${1#*=}"; shift ;;
    --server|-s)      SERVER_OPT="${2:-}"; shift 2 ;;
    --server=*)       SERVER_OPT="${1#*=}"; shift ;;
    --name|-n)        NAME_OPT="${2:-}"; shift 2 ;;
    --name=*)         NAME_OPT="${1#*=}"; shift ;;
    --registry)       NPM_REGISTRY="${2:-}"; shift 2 ;;
    --registry=*)     NPM_REGISTRY="${1#*=}"; shift ;;
    --skip-login|--no-prompt) SKIP_LOGIN=1; shift ;;
    --login)          WITH_LOGIN=1; shift ;;
    --uninstall)      UNINSTALL=1; shift ;;
    --dry-run)        DRY_RUN=1; shift ;;
    -h|--help)        usage ;;
    *)                die "未知参数: ${1}（使用 --help 查看用法）" ;;
  esac
done

# ---------- 平台探测 ----------
OS="$(uname -s)"
ARCH_RAW="$(uname -m)"
case "$ARCH_RAW" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64)  ARCH="x64" ;;
  *)             ARCH="$ARCH_RAW" ;;
esac
IS_WSL=0
[[ "$OS" == "Linux" ]] && grep -qiE 'microsoft|wsl' /proc/version 2>/dev/null && IS_WSL=1

printf "${C_BOLD}agent-web-service 一键安装器${C_RESET}\n"
printf "${C_DIM}  系统: %s (%s)%s | 版本: %s | 引擎: %s${C_RESET}\n" \
  "$OS" "$ARCH" "$([[ "$IS_WSL" == "1" ]] && echo ' · WSL2' || echo '')" "$PKG_VERSION" "$ENGINE_MODE"

# ---------- 确保 PATH 含常见用户 bin 目录 ----------
ensure_path_entry() {
  local dir="$1"
  [[ -d "$dir" ]] || return 0
  case ":${PATH}:" in
    *":${dir}:"*) ;;
    *) export PATH="${dir}:${PATH}" ;;
  esac
}

persist_path_in_profile() {
  local dir="$1" line
  line="export PATH=\"${dir}:\$PATH\""
  for rc in "${HOME}/.zshrc" "${HOME}/.bashrc" "${HOME}/.profile"; do
    if [[ -f "$rc" ]]; then
      grep -Fq "$dir" "$rc" 2>/dev/null || printf '\n# agent-web-service\n%s\n' "$line" >> "$rc"
    fi
  done
}

ensure_path_entry "${HOME}/.local/bin"
ensure_path_entry "${HOME}/.local/node/bin"
ensure_path_entry "/opt/homebrew/bin"
ensure_path_entry "/usr/local/bin"

# ---------- Node.js 检测与自动补齐 (>=18) ----------
node_major() {
  command -v node >/dev/null 2>&1 || { echo 0; return; }
  node -p 'Number(process.versions.node.split(".")[0]) || 0' 2>/dev/null || echo 0
}

install_node_userland() {
  local node_ver="v22.14.0" os_tag="" url="" dest="${HOME}/.local/node" tmp_tgz=""
  case "$OS" in
    Darwin) os_tag="darwin" ;;
    Linux)  os_tag="linux" ;;
    *)      die "不支持自动安装 Node.js 的系统: ${OS}，请手动安装 Node.js >= 18 后重试" ;;
  esac
  [[ "$ARCH" == "arm64" || "$ARCH" == "x64" ]] || die "不支持自动安装 Node.js 的架构: ${ARCH_RAW}"
  url="https://nodejs.org/dist/${node_ver}/node-${node_ver}-${os_tag}-${ARCH}.tar.gz"
  tmp_tgz="$(mktemp "${TMPDIR:-/tmp}/node-install.XXXXXX.tar.gz")"
  trap 'rm -f -- "$tmp_tgz"' RETURN
  step "下载并安装用户级 Node.js ${node_ver} (${os_tag}-${ARCH}) 到 ${dest}"
  curl -fsSL --proto '=https' --tlsv1.2 --retry 3 --retry-delay 2 "$url" -o "$tmp_tgz" \
    || die "下载 Node.js 失败，请检查网络或手动安装 Node.js >= 18"
  rm -rf "$dest"
  mkdir -p "$dest"
  tar -xzf "$tmp_tgz" -C "$dest" --strip-components=1
  ensure_path_entry "${dest}/bin"
  persist_path_in_profile "${dest}/bin"
  ok "Node.js $(node -v) 已安装到 ${dest}"
}

ensure_node() {
  local major
  major="$(node_major)"
  if [[ "$major" -ge 18 ]] && command -v npm >/dev/null 2>&1; then
    ok "Node.js $(node -v) & npm $(npm -v) 已就绪"
    return 0
  fi
  warn "未检测到 Node.js >= 18（当前: $(command -v node >/dev/null 2>&1 && node -v || echo '未安装')），正在自动安装..."
  if [[ "$OS" == "Darwin" ]] && command -v brew >/dev/null 2>&1; then
    if brew install node; then
      ensure_path_entry "/opt/homebrew/bin"
      ensure_path_entry "/usr/local/bin"
      if [[ "$(node_major)" -ge 18 ]] && command -v npm >/dev/null 2>&1; then
        ok "通过 Homebrew 安装 Node.js $(node -v) 成功"
        return 0
      fi
    fi
  fi
  install_node_userland
}

# ---------- 清理旧版逐引擎常驻服务 ----------
cleanup_legacy_services() {
  local id label pkg
  for id in $LEGACY_ENGINE_IDS; do
    label="$(label_of "$id")"
    pkg="$(pkg_of "$id")"
    if [[ "$OS" == "Darwin" && -f "${HOME}/Library/LaunchAgents/${label}.plist" ]]; then
      warn "停用旧版单引擎常驻服务: ${label}（已收敛到统一 Hub 服务）"
      launchctl bootout "gui/$(id -u)/${label}" 2>/dev/null || true
      rm -f "${HOME}/Library/LaunchAgents/${label}.plist"
    elif [[ "$OS" == "Linux" && -f "${HOME}/.config/systemd/user/${pkg}.service" ]]; then
      warn "停用旧版单引擎常驻服务: ${pkg}.service（已收敛到统一 Hub 服务）"
      systemctl --user disable --now "${pkg}.service" 2>/dev/null || true
      rm -f "${HOME}/.config/systemd/user/${pkg}.service"
      systemctl --user daemon-reload 2>/dev/null || true
    fi
  done
}

# ---------- dry-run ----------
if [[ "$DRY_RUN" == "1" ]]; then
  step "预览计划（--dry-run，不做任何改动）"
  if [[ "$UNINSTALL" == "1" ]]; then
    echo "  1. 停止并移除统一 Hub 后台服务（launchd / systemd）"
    echo "  2. 清理旧版逐引擎后台服务（若存在）"
    echo "  3. 保留 ~/.agent-web-service 数据目录"
  else
    echo "  1. 检查/自动安装 Node.js >= 18（当前: $(command -v node >/dev/null 2>&1 && node -v || echo '未安装')）"
    echo "  2. 全局安装 agent-web-service@${PKG_VERSION}（无 root 权限时自动安装到 ~/.local）"
    echo "  3. 清理旧版逐引擎常驻服务（若存在）"
    echo "  4. 运行 agent-web-service setup --engine ${ENGINE_MODE}（注册单一后台服务，开启本机全部已装 CLI 的 Web Service API）"
    [[ "$WITH_LOGIN" == "1" ]] && echo "  5. 绑定 oneNat（可选：单隧道将本地 API 映射到外网）" || echo "  5. 本地 API 开箱即用（如需公网映射，后续随时运行 agent-web-service login）"
  fi
  exit 0
fi

# ---------- 卸载 ----------
if [[ "$UNINSTALL" == "1" ]]; then
  step "卸载 agent-web-service 后台服务"
  if command -v agent-web-service >/dev/null 2>&1; then
    agent-web-service setup --uninstall || true
  fi
  cleanup_legacy_services
  ok "卸载完成（配置与历史数据保留在 ~/.agent-web-service；如需彻底删除 npm 包可运行 npm uninstall -g agent-web-service）"
  exit 0
fi

# ---------- 1/4 检查/补齐 Node.js ----------
step "[1/4] 检查运行环境"
ensure_node

# ---------- 2/4 全局安装 agent-web-service（免 sudo、自动规避缓存权限问题） ----------
step "[2/4] 安装 agent-web-service@${PKG_VERSION}"
NPM_PREFIX="$(npm prefix -g 2>/dev/null || true)"
NPM_ARGS=(install -g "agent-web-service@${PKG_VERSION}" --no-audit --no-fund)
[[ -n "$NPM_REGISTRY" ]] && NPM_ARGS+=(--registry="$NPM_REGISTRY")

# 如果全局目录不可写，自动切到 ~/.local（免 sudo）
if [[ -z "$NPM_PREFIX" || ! -w "$NPM_PREFIX" || ( -d "${NPM_PREFIX}/lib/node_modules" && ! -w "${NPM_PREFIX}/lib/node_modules" ) ]]; then
  mkdir -p "${HOME}/.local/bin" "${HOME}/.local/lib/node_modules"
  export npm_config_prefix="${HOME}/.local"
  ensure_path_entry "${HOME}/.local/bin"
  persist_path_in_profile "${HOME}/.local/bin"
  ok "全局目录无写权限，自动安装到用户目录 ${HOME}/.local"
fi

# 规避部分机器 ~/.npm/_cacache 属主异常导致的 EPERM
if [[ -d "${HOME}/.npm/_cacache" && ! -w "${HOME}/.npm/_cacache" ]]; then
  NPM_CACHE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/aws-npm-cache.XXXXXX")"
  trap 'rm -rf -- "$NPM_CACHE_DIR"' EXIT
  NPM_ARGS+=(--cache "$NPM_CACHE_DIR")
fi

if ! npm "${NPM_ARGS[@]}"; then
  # 兜底用临时缓存重试一次（部分 macOS 上 ~/.npm/_cacache 子文件属 root 但父目录可写）
  NPM_CACHE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/aws-npm-cache.XXXXXX")"
  trap 'rm -rf -- "$NPM_CACHE_DIR"' EXIT
  warn "首次安装失败，切换干净缓存重试..."
  npm "${NPM_ARGS[@]}" --cache "$NPM_CACHE_DIR" || die "npm 安装失败，请检查网络（中国大陆可加 --registry https://registry.npmmirror.com 重试）"
fi

ensure_path_entry "$(npm prefix -g 2>/dev/null || echo "${HOME}/.local")/bin"
AWS_BIN="$(command -v agent-web-service || true)"
[[ -n "$AWS_BIN" ]] || die "安装完成但未在 PATH 中找到 agent-web-service，请重新打开终端后运行 agent-web-service setup"
ok "已安装 $($AWS_BIN version 2>/dev/null || echo "agent-web-service") (${AWS_BIN})"

# ---------- 3/4 停用旧版逐引擎后台服务 ----------
step "[3/4] 迁移旧版逐引擎服务（若有）"
cleanup_legacy_services
ok "后台服务检查完成"

# ---------- 4/4 初始化单 Hub 后台服务（本地 API 即刻可用；传 --login 时同步绑定 oneNat） ----------
step "[4/4] 启动统一后台服务并开启本机 Web Service API"
SETUP_ARGS=(setup --engine "$ENGINE_MODE")
[[ -n "$SERVER_OPT" ]] && SETUP_ARGS+=(--server "$SERVER_OPT")
[[ -n "$NAME_OPT" ]] && SETUP_ARGS+=(--name "$NAME_OPT")
[[ "$WITH_LOGIN" == "1" ]] && SETUP_ARGS+=(--login)
[[ "$SKIP_LOGIN" == "1" ]] && SETUP_ARGS+=(--skip-login)

if [[ "$WITH_LOGIN" == "1" && ! -t 0 && -r /dev/tty ]]; then
  "$AWS_BIN" "${SETUP_ARGS[@]}" < /dev/tty
else
  "$AWS_BIN" "${SETUP_ARGS[@]}"
fi
