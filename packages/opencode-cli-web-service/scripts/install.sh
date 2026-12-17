#!/bin/bash
# install.sh — 安装 opencode-web-service 为 launchd 常驻服务。
#
# 两种模式：
#   1) 本地仓库模式（在仓库里执行 bash scripts/install.sh）：rsync 同步 server/vendor 到目标目录；
#   2) 在线模式（curl -fsSL .../install.sh | bash）：从 npm registry 拉 opencode-cli-web-service tarball
#      （https://registry.npmjs.org/opencode-cli-web-service/-/opencode-cli-web-service-<version>.tgz，
#       不依赖 GitHub 仓库可见性），解压到目标目录。
#
# 用法: bash scripts/install.sh [--port N] [--remote] [--reset-key] [--version x.y.z]
# 环境变量: OPENCODE_WS_VERSION（在线模式指定版本，缺省 latest）、OPENCODE_BIN（opencode 可执行文件路径，缺省依次找 PATH、/usr/local/bin、/opt/homebrew/bin、~/.opencode/bin、~/.local/bin）
set -euo pipefail

PLUGIN_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd)"
LABEL="com.opencode.webservice"
APP_DIR="${HOME}/.opencode/opencode-web-service"
PLIST_SRC="${PLUGIN_ROOT}/launchd/${LABEL}.plist.tpl"
PLIST_DST="${HOME}/Library/LaunchAgents/${LABEL}.plist"
PORT=3084
REMOTE=0
RESET_KEY=0
VERSION="${OPENCODE_WS_VERSION:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) PORT="$2"; shift 2;;
    --remote) REMOTE=1; shift;;
    --reset-key) RESET_KEY=1; shift;;
    --version) VERSION="$2"; shift 2;;
    *) echo "未知参数: $1"; exit 1;;
  esac
done

NODE_BIN="$(command -v node || true)"
if [[ -z "${NODE_BIN}" ]]; then
  for c in /usr/local/bin/node /opt/homebrew/bin/node "${HOME}/.local/bin/node" "${HOME}/.nvm/versions/node"/*/bin/node; do
    [[ -x "$c" ]] && NODE_BIN="$c" && break
  done
fi
[[ -n "${NODE_BIN}" ]] || { echo "错误: 未找到 node，请先安装 Node.js >= 18"; exit 1; }
NODE_BIN="$(cd "$(dirname "$NODE_BIN")" && pwd)/$(basename "$NODE_BIN")"

# opencode 可执行文件：launchd 的 PATH 不含用户级目录，安装时解析成绝对路径写进配置
OPENCODE_BIN="${OPENCODE_BIN:-$(command -v opencode || true)}"
if [[ -z "${OPENCODE_BIN}" ]]; then
  for c in /usr/local/bin/opencode /opt/homebrew/bin/opencode "${HOME}/.opencode/bin/opencode" "${HOME}/.local/bin/opencode"; do
    [[ -x "$c" ]] && OPENCODE_BIN="$c" && break
  done
fi
[[ -n "${OPENCODE_BIN}" ]] || OPENCODE_BIN="opencode"
OPENCODE_BIN="$(cd "$(dirname "$OPENCODE_BIN")" && pwd)/$(basename "$OPENCODE_BIN")"

LOCAL_MODE=0
[[ -n "${PLUGIN_ROOT}" && -d "${PLUGIN_ROOT}/server" && -f "${PLUGIN_ROOT}/package.json" ]] && LOCAL_MODE=1

if [[ "$LOCAL_MODE" == "1" ]]; then
  echo "==> 本地仓库模式；目标目录: ${APP_DIR}"
  mkdir -p "${APP_DIR}/logs"
  echo "==> 同步 server/ -> ${APP_DIR}/app/"
  rsync -a --delete "${PLUGIN_ROOT}/server/" "${APP_DIR}/app/"
  if [[ -d "${PLUGIN_ROOT}/vendor" ]]; then
    echo "==> 同步 vendor/ -> ${APP_DIR}/vendor/"
    rsync -a --delete "${PLUGIN_ROOT}/vendor/" "${APP_DIR}/vendor/"
  fi
else
  # ---------- 在线模式：npm registry tarball（支持 curl | bash） ----------
  echo "==> 在线安装模式（npm registry tarball）"
  if [[ -z "$VERSION" || "$VERSION" == "latest" ]]; then
    VERSION="$(curl -fsSL https://registry.npmjs.org/opencode-cli-web-service | python3 -c "import json,sys;print(json.load(sys.stdin)['dist-tags']['latest'])")"
  fi
  TARBALL_URL="https://registry.npmjs.org/opencode-cli-web-service/-/opencode-cli-web-service-${VERSION}.tgz"
  echo "==> 拉取 ${TARBALL_URL}"
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
  curl -fsSL "$TARBALL_URL" -o "${TMP}/pkg.tgz"
  mkdir -p "${APP_DIR}/logs"
  # npm tarball 顶层是 package/，落成 app/ 与 vendor/
  tar -xzf "${TMP}/pkg.tgz" -C "$TMP"
  rsync -a --delete "${TMP}/package/server/" "${APP_DIR}/app/"
  if [[ -d "${TMP}/package/vendor" ]]; then
    rsync -a --delete "${TMP}/package/vendor/" "${APP_DIR}/vendor/"
  fi
fi

CONFIG="${APP_DIR}/config.json"
if [[ ! -f "$CONFIG" ]]; then
  KEY="ows_$(openssl rand -hex 24 2>/dev/null || head -c 24 /dev/urandom | xxd -p -c 64)"
  cat > "$CONFIG" <<EOF
{
  "port": ${PORT},
  "bind": "127.0.0.1",
  "allowRemote": false,
  "corsOrigins": ["*"],
  "opencodeBin": "${OPENCODE_BIN}",
  "defaultMode": "workspace-write",
  "apiKeys": ["${KEY}"]
}
EOF
  chmod 600 "$CONFIG"
  echo "==> 已生成配置与首个 API Key: ${CONFIG}"
else
  # 用 python3 合并：仅补齐缺失字段；--port/--remote/--reset-key 生效
  python3 - "$CONFIG" "$PORT" "$REMOTE" "$RESET_KEY" "$OPENCODE_BIN" <<'PYEOF'
import json, sys, secrets
cfg_path, port, remote, reset_key, opencode_bin = sys.argv[1], int(sys.argv[2]), sys.argv[3] == "1", sys.argv[4] == "1", sys.argv[5]
cfg = json.load(open(cfg_path))
cfg.setdefault("port", port)
cfg["opencodeBin"] = cfg.get("opencodeBin") or opencode_bin
if remote:
    cfg["bind"] = "0.0.0.0"
    cfg["allowRemote"] = True
if reset_key or not cfg.get("apiKeys"):
    cfg["apiKeys"] = ["ows_" + secrets.token_hex(24)]
    print("==> 已生成新的 API Key")
json.dump(cfg, open(cfg_path, "w"), ensure_ascii=False, indent=2)
PYEOF
  chmod 600 "$CONFIG"
fi

if [[ "$REMOTE" == "1" ]]; then
  echo "!! 警告: 已开启远程访问 (bind=0.0.0.0, allowRemote=true)。"
  echo "!! 该 API 能驱动智能体在本机执行命令，请确认 API Key 强度与网络暴露面（防火墙/反代 TLS）。"
fi

if [[ "$LOCAL_MODE" != "1" ]]; then
  # 在线模式：launchd 模板从 tarball 里取
  PLIST_SRC="${APP_DIR}/app/../launchd/${LABEL}.plist.tpl"
  [[ -f "$PLIST_SRC" ]] || PLIST_SRC="${TMP}/package/launchd/${LABEL}.plist.tpl"
fi

echo "==> 写入 launchd plist: ${PLIST_DST}"
mkdir -p "${HOME}/Library/LaunchAgents"
sed -e "s|__NODE__|${NODE_BIN}|g" \
    -e "s|__APP_DIR__|${APP_DIR}|g" \
    -e "s|__HOME__|${HOME}|g" \
    -e "s|__NODE_DIR__|$(dirname "$NODE_BIN")|g" \
    "$PLIST_SRC" > "$PLIST_DST"

echo "==> 加载并启动服务"
launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null || true
# bootout 是异步的：等标签真正移除再 bootstrap，失败重试两次
for i in 1 2 3; do
  if launchctl bootstrap "gui/$(id -u)" "$PLIST_DST" 2>/dev/null; then
    break
  fi
  sleep 2
done
launchctl kickstart -k "gui/$(id -u)/${LABEL}"

echo "==> 等待服务就绪"
PORT_CFG="$(python3 -c "import json;print(json.load(open('$CONFIG'))['port'])")"
for i in $(seq 1 20); do
  if curl -sf "http://127.0.0.1:${PORT_CFG}/api/v1/healthz" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
if curl -sf "http://127.0.0.1:${PORT_CFG}/api/v1/system/status" -H "Authorization: Bearer $(python3 -c "import json;print(json.load(open('$CONFIG'))['apiKeys'][0])")" | grep -q '"ok":true'; then
  echo "✅ 服务已就绪: http://127.0.0.1:${PORT_CFG}"
  echo "   文档:    http://127.0.0.1:${PORT_CFG}/docs"
  echo "   API Key: 请查看 ${CONFIG} (字段 apiKeys)"
  echo "   oneNat:  opencode-onenat login（公网中继，可选）"
  echo "   日志:    ${APP_DIR}/logs/"
else
  echo "⚠️ 服务未在预期时间内就绪，请查看日志: ${APP_DIR}/logs/launchd.err.log"
  exit 1
fi
