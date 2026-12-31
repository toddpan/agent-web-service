#!/usr/bin/env bash
# =============================================================================
# antigravity-web-service SKILL 一键安装脚本
#
# 用途：把 antigravity-web-service 插件的 SKILL.md 安装到当前用户的技能目录，
#       让 AI 智能体即刻学会如何通过 Web Service API 驱动 Antigravity。
#
# 一键安装（在任意目录执行，自定位插件根目录）：
#   bash <plugin-root>/scripts/install-skill.sh
#   或 npm 全局安装后：bash "$(npm root -g)/antigravity-web-service/scripts/install-skill.sh"
#
# 指定安装位置（可选）：
#   bash install-skill.sh --dir ~/.agents/skills     # agents 约定目录（默认）
#   bash install-skill.sh --dir ~/.claude/skills     # Claude Code 用户级技能目录
#   bash install-skill.sh --dir /path/to/.dsh/skills # DSH 项目级技能目录
#
# 卸载：
#   bash install-skill.sh --uninstall [--dir <同上>]
# =============================================================================
set -euo pipefail

REPO="toddpan/agent-web-service"
BRANCH="${AWS_BRANCH:-main}"
PKG="antigravity-web-service"
SKILL_NAME="antigravity-web-service"
RAW_BASE="https://raw.githubusercontent.com/${REPO}/${BRANCH}/packages/${PKG}/skills/antigravity-web-service"

# ---------- 自定位 ----------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(dirname "${SCRIPT_DIR}")"
LOCAL_SKILL="${PLUGIN_ROOT}/skills/antigravity-web-service/SKILL.md"

# ---------- 参数解析 ----------
TARGET_DIR="${HOME}/.agents/skills"
MODE="install"
while [[ $# -gt 0 ]]; do
  case "${1}" in
    --uninstall)
      MODE="uninstall"
      shift
      ;;
    --dir)
      TARGET_DIR="${2}"
      shift 2
      ;;
    --branch)
      BRANCH="${2}"
      RAW_BASE="https://raw.githubusercontent.com/${REPO}/${BRANCH}/packages/${PKG}/skills/antigravity-web-service"
      shift 2
      ;;
    -h|--help)
      sed -n '2,22p' "${0}"
      exit 0
      ;;
    *)
      echo "未知参数: ${1}（用 --help 查看用法）" >&2
      exit 1
      ;;
  esac
done

INSTALL_DIR="${TARGET_DIR%//}/${SKILL_NAME}"
SKILL_FILE="${INSTALL_DIR}/SKILL.md"

# ---------- 卸载入口 ----------
if [[ "${MODE}" == "uninstall" ]]; then
  if [[ -d "${INSTALL_DIR}" ]]; then
    rm -rf "${INSTALL_DIR}"
    echo "✓ 已卸载 SKILL: ${INSTALL_DIR}"
  else
    echo "ℹ️ 未发现已安装的 SKILL: ${INSTALL_DIR}"
  fi
  exit 0
fi

mkdir -p "${INSTALL_DIR}"

# ---------- 取 SKILL.md：优先本地插件目录，缺失时在线下载 ----------
if [[ -f "${LOCAL_SKILL}" ]]; then
  cp "${LOCAL_SKILL}" "${SKILL_FILE}"
  echo "✓ SKILL.md 已从插件目录安装: ${SKILL_FILE}（源：${LOCAL_SKILL}）"
else
  echo "· 本地未找到 SKILL.md（${LOCAL_SKILL}），改从 GitHub 拉取…"
  TMP_FILE="$(mktemp)"
  trap 'rm -f "${TMP_FILE}"' EXIT
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 10 -o "${TMP_FILE}" "${RAW_BASE}/SKILL.md" || { echo "✗ 下载失败：${RAW_BASE}/SKILL.md" >&2; exit 1; }
  elif command -v wget >/dev/null 2>&1; then
    wget -q --tries=3 --timeout=10 -O "${TMP_FILE}" "${RAW_BASE}/SKILL.md" || { echo "✗ 下载失败：${RAW_BASE}/SKILL.md" >&2; exit 1; }
  else
    echo "✗ 需要 curl 或 wget 之一来下载文件" >&2
    exit 1
  fi
  if ! grep -q '^name:' "${TMP_FILE}" || ! grep -q '^description:' "${TMP_FILE}"; then
    echo "✗ 下载内容不是合法的 SKILL.md（缺少 frontmatter），已中止" >&2
    exit 1
  fi
  mv "${TMP_FILE}" "${SKILL_FILE}"
  trap - EXIT
  echo "✓ SKILL.md 已在线安装: ${SKILL_FILE}"
fi

echo
echo "完成！AI 智能体现在可以通过 skill 名称 '${SKILL_NAME}' 加载完整使用说明。"
echo "  - 卸载：bash ${0} --uninstall --dir ${TARGET_DIR}"
