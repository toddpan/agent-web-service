#!/bin/bash
# install.sh — agent-web-service 家族在线一键安装（curl 管道安全：不依赖脚本自身路径）。
#
# 做什么：全局安装伞包 agent-web-service 与（按引擎探测选定的）插件 npm 包，
#         然后委托各插件自带的 scripts/install.sh 完成「配置生成 + launchd/systemd 常驻注册」，
#         最后做健康检查并打印访问信息。
#
# 用法:
#   bash install.sh [--engine auto|all|zcode[,claude-code][,codex][,pi][,opencode]] [--port N] [--remote]
#                   [--reset-key] [--plugin-version <v>] [--skip-umbrella]
#                   [--uninstall] [--dry-run] [-h]
#
# 一键（联网机器，需已装 Node ≥18 与 npm）:
#   curl -fsSL "$(npm view agent-web-service dist.tarball)" | tar -xzO package/scripts/install.sh | bash -s --
#
# 逐插件安装（等价，走各包自带安装器，经真实文件路径运行）:
#   npm i -g <包名> && bash "$(npm root -g)/<包名>/scripts/install.sh"
#
# 说明:
#   - macOS: 服务由 launchd（KeepAlive）托管；Linux: 由 systemd 用户级单元托管；
#     其他平台只做 npm 安装并打印手动启动命令。
#   - 默认只监听 127.0.0.1；--remote 会开 0.0.0.0 + allowRemote（API 可驱动智能体在本机执行
#     命令，务必确认 Key 强度与网络暴露面）。
#   - --uninstall 只停止并移除常驻服务（数据目录保留），与各插件 uninstall.sh 语义一致。
set -uo pipefail

# ---------- 引擎表（与合并项目 lib/engines.mjs 保持一致） ----------
ENGINE_IDS="zcode claude-code codex pi opencode"
pkg_of()   { case "$1" in zcode) echo "zcode-web-service";; claude-code) echo "claude-code-web-service";; codex) echo "codex-web-service";; pi) echo "pi-web-service";; opencode) echo "opencode-cli-web-service";; esac; }
port_of()  { case "$1" in zcode) echo 3081;; claude-code) echo 3082;; codex) echo 3083;; pi) echo 3091;; opencode) echo 3084;; esac; }
dir_of()   { case "$1" in zcode) echo "${HOME}/.zcode/zcode-web-service";; claude-code) echo "${HOME}/.claude/claude-code-web-service";; codex) echo "${HOME}/.codex/codex-web-service";; pi) echo "${HOME}/.pi/pi-web-service";; opencode) echo "${HOME}/.opencode/opencode-web-service";; esac; }
label_of() { case "$1" in zcode) echo "com.zcode.webservice";; claude-code) echo "com.claude-code.webservice";; codex) echo "com.codex.webservice";; pi) echo "com.pi.webservice";; opencode) echo "com.opencode.webservice";; esac; }

detect_engine() {
  case "$1" in
    zcode)       [[ -x "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs" ]] && return 0
                 command -v zcode >/dev/null 2>&1 && return 0; return 1;;
    claude-code) command -v claude >/dev/null 2>&1;;
    codex)       command -v codex >/dev/null 2>&1;;
    pi)          command -v pi >/dev/null 2>&1;;
    opencode)    command -v opencode >/dev/null 2>&1 || [[ -x "${HOME}/.opencode/bin/opencode" ]] && return 0; return 1;;
    *) return 1;;
  esac
}

# ---------- 参数 ----------
ENGINE_MODE="auto"
PLUGIN_VERSION="latest"
SKIP_UMBRELLA=0
UNINSTALL=0
DRY_RUN=0
PORT_OPT=""; REMOTE_OPT=0; RESET_KEY_OPT=0

usage() { sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; exit 0; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --engine) ENGINE_MODE="${2:-}"; shift 2;;
    --port) PORT_OPT="$2"; shift 2;;
    --remote) REMOTE_OPT=1; shift;;
    --reset-key) RESET_KEY_OPT=1; shift;;
    --plugin-version) PLUGIN_VERSION="${2:-latest}"; shift 2;;
    --skip-umbrella) SKIP_UMBRELLA=1; shift;;
    --uninstall) UNINSTALL=1; shift;;
    --dry-run) DRY_RUN=1; shift;;
    -h|--help) usage;;
    *) echo "未知参数: ${1}（-h 看用法）"; exit 1;;
  esac
done

say()  { echo "==> $*"; }
warn() { echo "⚠️  $*" >&2; }
die()  { echo "✗ $*" >&2; exit 1; }
run()  { if [[ "$DRY_RUN" == "1" ]]; then echo "    [dry-run] $*"; else "$@"; fi }

# ---------- 解析引擎列表 ----------
resolve_engines() {
  local mode="$1" id out=""
  case "$mode" in
    auto)
      for id in $ENGINE_IDS; do detect_engine "$id" && out="$out $id"; done
      if [[ -z "${out// /}" ]]; then
        warn "未检测到任何 agent CLI（zcode / claude / codex / pi / opencode），将安装全部插件（其安装器会在 CLI 缺失时报错，可按需重跑）"
        out=" $ENGINE_IDS"
      fi;;
    all) out=" $ENGINE_IDS";;
    *)
      local IFS=','
      for id in $mode; do
        case " $ENGINE_IDS " in *" $id "*) out="$out $id";; *) die "未知引擎: ${id}（可选: ${ENGINE_IDS}）";; esac
      done;;
  esac
  echo "$out"
}
ENGINES="$(resolve_engines "$ENGINE_MODE")" || exit 1
ENGINES="${ENGINES# }"

# ---------- 环境检查 ----------
command -v node >/dev/null 2>&1 || die "未找到 node，请先安装 Node.js >= 18（https://nodejs.org）"
command -v npm  >/dev/null 2>&1 || die "未找到 npm"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
[[ "$NODE_MAJOR" -ge 18 ]] || die "Node 版本过低（$(node -v)），需要 >= 18"
OS="$(uname -s)"
case "$OS" in
  Darwin) SERVICE_KIND="launchd";;
  Linux)  SERVICE_KIND="systemd"; command -v systemctl >/dev/null 2>&1 || SERVICE_KIND="none";;
  *)      SERVICE_KIND="none";;
esac

echo "agent-web-service 家族安装器"
echo "  系统: ${OS}（服务托管: ${SERVICE_KIND}） | Node: $(node -v) | 插件版本: $PLUGIN_VERSION"
if [[ "$UNINSTALL" == "1" ]]; then echo "  模式: 卸载（只停服务，数据目录保留）"; else echo "  引擎: $ENGINES"; fi
[[ -n "$PORT_OPT" ]] && echo "  端口: ${PORT_OPT}（透传各插件安装器）"
[[ "$REMOTE_OPT" == "1" ]] && warn "已选 --remote：将监听 0.0.0.0 并允许远程访问，API 可驱动智能体在本机执行命令，请确认网络安全。"
echo

# ---------- 计划（dry-run 到此为止） ----------
if [[ "$DRY_RUN" == "1" ]]; then
  say "---- dry-run 计划 ----"
  if [[ "$UNINSTALL" != "1" ]]; then
    PKG_LIST=""
    for id in $ENGINES; do PKG_LIST="$PKG_LIST $(pkg_of "$id")@$PLUGIN_VERSION"; done
    [[ "$SKIP_UMBRELLA" == "1" ]] || PKG_LIST="agent-web-service@latest$PKG_LIST"
    echo "  npm install -g $PKG_LIST"
  fi
  for id in $ENGINES; do
    if [[ "$UNINSTALL" == "1" ]]; then
      echo "  [$id] $(label_of "$id")：$([ "$SERVICE_KIND" = launchd ] && echo 'launchctl bootout + 删 plist' || echo 'systemctl --user disable --now + 删 unit')"
    else
      echo "  [$id] 委托 $(pkg_of "$id") 自带安装器：配置生成 → $SERVICE_KIND 常驻注册 → 健康检查（端口 $(port_of "$id")，数据目录 $(dir_of "$id")）"
    fi
  done
  say "计划结束（未做任何改动）"
  exit 0
fi

# ---------- 卸载 ----------
if [[ "$UNINSTALL" == "1" ]]; then
  NPM_ROOT="$(npm root -g 2>/dev/null || true)"
  for id in $ENGINES; do
    label="$(label_of "$id")"
    say "[$id] 停止并移除 $label"
    if [[ "$SERVICE_KIND" == "launchd" ]]; then
      launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
      rm -f "${HOME}/Library/LaunchAgents/$label.plist"
    elif [[ "$SERVICE_KIND" == "systemd" ]]; then
      systemctl --user disable --now "$(pkg_of "$id").service" 2>/dev/null || true
      rm -f "${HOME}/.config/systemd/user/$(pkg_of "$id").service"
      systemctl --user daemon-reload 2>/dev/null || true
    fi
    if [[ -n "$NPM_ROOT" && -x "$NPM_ROOT/$(pkg_of "$id")/scripts/uninstall.sh" ]]; then
      bash "$NPM_ROOT/$(pkg_of "$id")/scripts/uninstall.sh" 2>/dev/null || true
    fi
    echo "    数据保留在 $(dir_of "$id")/（彻底清除请自行 rm -rf）"
  done
  say "完成。数据目录已保留；如需同时移除 npm 包：npm uninstall -g zcode-web-service claude-code-web-service codex-web-service pi-web-service opencode-web-service agent-web-service（按需选择）"
  exit 0
fi

# ---------- 安装 npm 包 ----------
INSTALL_LIST=""
[[ "$SKIP_UMBRELLA" == "1" ]] || INSTALL_LIST="agent-web-service@latest"
for id in $ENGINES; do INSTALL_LIST="$INSTALL_LIST $(pkg_of "$id")@$PLUGIN_VERSION"; done
say "npm install -g $INSTALL_LIST"
if ! npm install -g $INSTALL_LIST; then
  die "npm 全局安装失败（网络/权限？）。可重跑，或手动: npm i -g $INSTALL_LIST"
fi

# ---------- 每个引擎：委托自带安装器（macOS）/ 生成 systemd 用户单元（Linux） ----------
NPM_ROOT="$(npm root -g)"
FAILED=""
PASS_ARGS=()
[[ -n "$PORT_OPT" ]] && PASS_ARGS+=(--port "$PORT_OPT")
[[ "$REMOTE_OPT" == "1" ]] && PASS_ARGS+=(--remote)
[[ "$RESET_KEY_OPT" == "1" ]] && PASS_ARGS+=(--reset-key)

for id in $ENGINES; do
  pkg="$(pkg_of "$id")"; root="$NPM_ROOT/$pkg"
  say "[$id] $pkg"
  if [[ ! -d "$root" ]]; then
    warn "[$id] 未找到安装目录 ${root}（npm 安装异常？），跳过"; FAILED="$FAILED $id"; continue
  fi
  if [[ "$SERVICE_KIND" == "launchd" ]]; then
    if [[ -f "$root/scripts/install.sh" ]]; then
      if bash "$root/scripts/install.sh" "${PASS_ARGS[@]+"${PASS_ARGS[@]}"}"; then
        echo "    ✓ $id 服务已就绪"
      else
        warn "[$id] 自带安装器执行失败（常见原因：agent CLI 未安装/路径不对）；跳过。可装好 CLI 后重跑本脚本"
        FAILED="$FAILED $id"
      fi
    else
      warn "[$id] 包内缺少 scripts/install.sh（版本过旧？），跳过服务注册"; FAILED="$FAILED $id"
    fi
  elif [[ "$SERVICE_KIND" == "systemd" ]]; then
    app_dir="$(dir_of "$id")"; port="$(port_of "$id")"; node_bin="$(command -v node)"
    mkdir -p "$app_dir" "${HOME}/.config/systemd/user"
    cat > "${HOME}/.config/systemd/user/$pkg.service" <<UNIT
[Unit]
Description=$pkg (agent-web-service family)
After=network.target

[Service]
ExecStart=$node_bin $root/server/service.mjs --data-dir $app_dir --port $port
Restart=always
RestartSec=5
Environment=PATH=$PATH

[Install]
WantedBy=default.target
UNIT
    systemctl --user daemon-reload
    systemctl --user enable --now "$pkg.service" && echo "    ✓ systemd 用户服务已启动: $pkg.service（端口 ${port}）"
    warn "[$id] Linux 提示：服务默认不强制 API Key（仅监听 127.0.0.1）。请尽快打开 http://127.0.0.1:$port$( [[ "$id" == zcode ]] && echo /api/v1)/settings/api-keys 创建 Key 并开启鉴权"
  else
    warn "[$id] 当前平台无 launchd/systemd，未注册常驻服务。手动启动: node $root/server/service.mjs --data-dir $(dir_of "$id") --port $(port_of "$id")"
  fi
done

# ---------- 健康检查汇总 ----------
echo
say "健康检查"
OK_LIST=""
for id in $ENGINES; do
  cfg="$(dir_of "$id")/config.json"; default="$(port_of "$id")"
  port="$(node -e "try{console.log(require('$cfg').port)}catch(e){console.log(0)}" 2>/dev/null || echo 0)"
  [[ "$port" == "0" || -z "$port" ]] && port="$default"
  if curl -sf -m 3 "http://127.0.0.1:$port/api/v1/healthz" >/dev/null 2>&1; then
    echo "  ✓ $id: http://127.0.0.1:$port  （文档 http://127.0.0.1:$port/api/v1/docs）"
    OK_LIST="$OK_LIST $id"
  else
    echo "  ✗ $id: 未就绪（端口 ${port}；安装日志见上方，macOS 另见 $(dir_of "$id")/logs/launchd.err.log）"
  fi
done

# ---------- 收尾说明 ----------
echo
if [[ -n "${OK_LIST// /}" ]]; then
  say "安装完成 ✓（就绪:${OK_LIST}）"
else
  warn "没有引擎就绪。排查: ① agent CLI 是否已装 ② 上方各安装器报错 ③ $( [[ "$SERVICE_KIND" == launchd ]] && echo 'launchctl list | grep webservice' || echo 'journalctl --user -u <包名>.service')"
fi
echo "  统一入口（已随伞包安装）:"
echo "    agent-web-service engines     # 引擎一览（版本/端口/数据目录/CLI 检测）"
echo "    agent-web-service status      # 本机健康检查"
echo "    agent-web-service onenat <引擎> login   # oneNat 公网中继设备码授权（如需公网访问）"
echo "  数据面鉴权 Key / 管理令牌: 各引擎数据目录下 config.json（apiKeys）与 admin-token"
[[ -n "${FAILED// /}" ]] && { warn "以下引擎未完成: ${FAILED}"; exit 1; }
exit 0
