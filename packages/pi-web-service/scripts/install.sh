#!/bin/bash
# install.sh — 同步服务端到稳定目录，生成配置与 API Key，注册并启动 launchd 常驻服务。
# 用法: bash scripts/install.sh [--port N] [--remote] [--reset-key] [--pi-cli /path/to/pi] [--default-mode yolo]
set -euo pipefail

PLUGIN_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LABEL="com.pi.webservice"
APP_DIR="${HOME}/.pi/pi-web-service"
PLIST_SRC="${PLUGIN_ROOT}/launchd/${LABEL}.plist.tpl"
PLIST_DST="${HOME}/Library/LaunchAgents/${LABEL}.plist"
PORT=3091
REMOTE=0
RESET_KEY=0
DEFAULT_MODE="yolo"
PI_CLI_ARG=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) PORT="$2"; shift 2;;
    --remote) REMOTE=1; shift;;
    --reset-key) RESET_KEY=1; shift;;
    --pi-cli) PI_CLI_ARG="$2"; shift 2;;
    --default-mode) DEFAULT_MODE="$2"; shift 2;;
    *) echo "未知参数: $1"; exit 1;;
  esac
done

NODE_BIN="$(command -v node || true)"
if [[ -z "${NODE_BIN}" ]]; then
  for c in /usr/local/bin/node /opt/homebrew/bin/node "${HOME}/.local/bin/node"; do
    [[ -x "$c" ]] && NODE_BIN="$c" && break
  done
fi
[[ -n "${NODE_BIN}" ]] || { echo "错误: 未找到 node，请先安装 Node.js >= 18"; exit 1; }
NODE_BIN="$(cd "$(dirname "$NODE_BIN")" && pwd)/$(basename "$NODE_BIN")"

# 探测 pi CLI（优先 --pi-cli / 环境变量 PI_CLI，其次 PATH / nvm bin / 常见路径）
PI_CLI="${PI_CLI_ARG:-${PI_CLI:-}}"
if [[ -z "$PI_CLI" ]]; then
  PI_CLI="$(command -v pi || true)"
fi
if [[ -z "$PI_CLI" ]]; then
  for nbin in "${HOME}/.nvm/versions/node/"*/bin; do
    [[ -x "$nbin/pi" ]] && PI_CLI="$nbin/pi" && break
  done
fi
[[ -n "$PI_CLI" && -x "$PI_CLI" ]] || { echo "错误: 未找到 pi CLI。请先安装 pi（npm i -g @earendil-works/pi-coding-agent）或用 --pi-cli 指定路径"; exit 1; }
PI_CLI="$(cd "$(dirname "$PI_CLI")" && pwd)/$(basename "$PI_CLI")"
PI_DIR="$(dirname "$PI_CLI")"

echo "==> 目标目录: ${APP_DIR}"
mkdir -p "${APP_DIR}/logs"
echo "==> 同步 server/ -> ${APP_DIR}/app/"
rsync -a --delete "${PLUGIN_ROOT}/server/" "${APP_DIR}/app/"
if [[ -d "${PLUGIN_ROOT}/vendor" ]]; then
  echo "==> 同步 vendor/ -> ${APP_DIR}/vendor/"
  rsync -a --delete "${PLUGIN_ROOT}/vendor/" "${APP_DIR}/vendor/"
fi

CONFIG="${APP_DIR}/config.json"

# 统一的配置/密钥初始化（首次与升级共用）：
#  1) config.json 缺失字段补齐（nodePath/piCli/defaultMode 等仅在缺失时填）
#  2) legacy config.apiKeys（强制鉴权、页面不可管理）迁移为可管理 Key（同值明文，客户端无感）并从 config 移除
#  3) --reset-key 生成全新默认 Key；无任何有效 Key 时生成初始 Key
#  Key 明文统一存 dataDir/api-keys.json（keys[]，custom+managed），config.json 不再保存明文
python3 - "$CONFIG" "$PORT" "$REMOTE" "$RESET_KEY" "$NODE_BIN" "$PI_CLI" "$DEFAULT_MODE" <<'PYEOF'
import json, os, secrets, sys, time
from hashlib import sha256

cfg_path, port, remote, reset_key, node_bin, pi_cli, default_mode = \
    sys.argv[1], int(sys.argv[2]), sys.argv[3] == "1", sys.argv[4] == "1", sys.argv[5], sys.argv[6], sys.argv[7]
data_dir = os.path.dirname(cfg_path)
store_path = os.path.join(data_dir, "api-keys.json")

def load_store():
    if os.path.exists(store_path):
        try:
            st = json.load(open(store_path))
            if isinstance(st, dict):
                return st
        except Exception:
            pass
    return {}

def save_store(st):
    st.setdefault("keys", [])
    st.setdefault("authEnabled", True)
    json.dump(st, open(store_path, "w"), ensure_ascii=False, indent=2)
    os.chmod(store_path, 0o600)

def add_key(st, plaintext, name="默认 Key"):
    st.setdefault("keys", []).append({
        "id": "key-" + secrets.token_hex(6),
        "name": name,
        "plaintext": plaintext,
        "custom": True,
        "managed": True,
        "status": "active",
        "createdAt": int(time.time() * 1000),
    })

cfg = {}
if os.path.exists(cfg_path):
    try:
        cfg = json.load(open(cfg_path))
    except Exception as e:
        print(f"==> 警告: config.json 解析失败({e})，视为新文件")
        cfg = {}

# 迁移 legacy apiKeys → keys-store（客户端无感，明文同值保留）
if cfg.get("apiKeys"):
    st = load_store()
    have = {k.get("plaintext") for k in st.get("keys", [])}
    migrated = 0
    for k in cfg["apiKeys"]:
        if k in have:
            continue
        add_key(st, k)
        migrated += 1
    if migrated:
        save_store(st)
        print(f"==> 已把 config.json 的 apiKeys 迁移为可管理 Key（api-keys.json，{migrated} 把）")
    cfg.pop("apiKeys", None)

cfg.setdefault("port", port)
cfg["nodePath"] = cfg.get("nodePath") or node_bin
cfg["piCli"] = cfg.get("piCli") or pi_cli
cfg.setdefault("defaultMode", default_mode)
if remote:
    cfg["bind"] = "0.0.0.0"
    cfg["allowRemote"] = True

st = load_store()
def active_count(st):
    now = time.time() * 1000
    return sum(1 for k in st.get("keys", [])
               if k.get("status") != "revoked" and (not k.get("expiresAt") or k["expiresAt"] > now))

if reset_key:
    st["keys"] = [k for k in st.get("keys", []) if not str(k.get("plaintext", "")).startswith("piws_")]
    add_key(st, "piws_" + secrets.token_hex(24))
    st["authEnabled"] = True
    save_store(st)
    print("==> 已生成全新的默认 API Key（见管理页复制）")
elif active_count(st) == 0:
    add_key(st, "piws_" + secrets.token_hex(24))
    save_store(st)
    print("==> 已生成初始 API Key（见管理页复制）")

json.dump(cfg, open(cfg_path, "w"), ensure_ascii=False, indent=2)
os.chmod(cfg_path, 0o600)
PYEOF
chmod 600 "$CONFIG" 2>/dev/null || true

if [[ "$REMOTE" == "1" ]]; then
  echo "!! 警告: 已开启远程访问 (bind=0.0.0.0, allowRemote=true)。"
  echo "!! 该 API 能驱动智能体在本机执行命令，请确认 API Key 强度与网络暴露面（防火墙/反代 TLS）。"
fi

echo "==> 写入 launchd plist: ${PLIST_DST}"
mkdir -p "${HOME}/Library/LaunchAgents"
sed -e "s|__NODE__|${NODE_BIN}|g" \
    -e "s|__APP_DIR__|${APP_DIR}|g" \
    -e "s|__HOME__|${HOME}|g" \
    -e "s|__NODE_DIR__|$(dirname "$NODE_BIN")|g" \
    -e "s|__PI_DIR__|${PI_DIR}|g" \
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
# 健康判定：healthz + auth 状态接口均熔 OK（Key 明文不在 config.json，用 keys-store 校验）
KEY_CFG="$(python3 -c "
import json, os
st = json.load(open('${APP_DIR}/api-keys.json'))
ks = [k['plaintext'] for k in st.get('keys', []) if k.get('status') == 'active']
print(ks[0] if ks else '')")"
if curl -sf "http://127.0.0.1:${PORT_CFG}/api/v1/healthz" >/dev/null 2>&1 \
   && curl -sf "http://127.0.0.1:${PORT_CFG}/api/v1/api-keys/auth" -H "Authorization: Bearer ${KEY_CFG}" | grep -q '"ok":true'; then
  echo "✅ 服务已就绪: http://127.0.0.1:${PORT_CFG}"
  echo "   文档:    http://127.0.0.1:${PORT_CFG}/docs"
  echo "   API Key: 管理页 http://127.0.0.1:${PORT_CFG}/api/v1/settings/api-keys（本机打开即用，可复制/轮换/吊销）"
  echo "            或查看 ${APP_DIR}/api-keys.json（keys[].plaintext）"
  echo "   日志:    ${APP_DIR}/logs/"
else
  echo "⚠️ 服务未在预期时间内就绪，请查看日志: ${APP_DIR}/logs/launchd.err.log"
  exit 1
fi
