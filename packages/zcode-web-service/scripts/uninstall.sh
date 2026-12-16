#!/bin/bash
# uninstall.sh — 停止并移除 launchd 服务。数据目录 ~/.zcode/zcode-web-service 保留，
# 如需彻底清除: rm -rf ~/.zcode/zcode-web-service
set -euo pipefail
LABEL="com.zcode.webservice"
launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null || true
rm -f "${HOME}/Library/LaunchAgents/${LABEL}.plist"
echo "已停止并移除 ${LABEL}。数据保留在 ~/.zcode/zcode-web-service/"
