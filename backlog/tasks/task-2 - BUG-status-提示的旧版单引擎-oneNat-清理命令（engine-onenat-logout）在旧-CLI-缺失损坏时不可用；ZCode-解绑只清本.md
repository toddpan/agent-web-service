---
id: task-2
title: 'BUG: status 提示的旧版单引擎 oneNat 清理命令（<engine>-onenat logout）在旧 CLI 缺失/损坏时不可用；ZCode 解绑只清本地未吊销服务端'
status: To Do
assignee:
created_date: '2026-12-22T10:23:46Z'
updated_date: '2026-12-22T10:23:46Z'
labels:
  - bug
  - onenat
  - cli
dependencies:
type: bug
ordinal: 2000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
环境：macOS，agent-web-service v0.4.6（~/.local 安装，launchd 注册正常）。

现象 1：agent-web-service status 检测到 2 个旧版单引擎 oneNat 绑定（PI / ZCode，状态文件 <engineDataDir>/onenat-relay/relay.json），提示运行 zcode-onenat logout / pi-onenat logout。但在旧版残留机器上：
- zcode-onenat 根本未安装（命令不存在）；
- pi-onenat 存在（/usr/local/bin/pi-onenat -> /usr/local/lib/node_modules/pi-web-service/server/onenat-cli.mjs）但已损坏，运行即 ERR_MODULE_NOT_FOUND: 找不到 pi-web-service/vendor/security-node/node-security.js（/usr/local 旧包不完整）。
用户按提示命令无法完成清理。实际可行路径是 agent-web-service onenat <engine> logout（启动器转调新伞包自带的 server/onenat-cli.mjs，读同一状态文件，可正常完成解绑）。

现象 2（关联观察）：两条引擎的解绑结果不对称——
- agent-web-service onenat pi logout → 「已解绑 oneNat 并吊销设备令牌」（服务端吊销）；
- agent-web-service onenat zcode logout → 「已清除本地 oneNat 绑定记录（ZCode Web Service 未运行）」（仅清本地）。
ZCode 的 relay.json 含 deviceTokenPlain，本地清除后服务端设备注册是否残留不明确（若残留即悬空记录）。需确认是设计如此还是遗漏。

建议：
1. status 的 legacy 提示改为 agent-web-service onenat <engine> logout（或先探测 <engine>-onenat 是否可用，不可用自动回退内置 CLI）；
2. 或提供 legacy relay.json 的自动清理入口（解绑确认后直接清除旧状态目录，无需用户手工 rm）；
3. 对齐两引擎解绑语义：zcode 路径是否也需要服务端吊销，并在输出中明确说明。
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 status 的 legacy oneNat 清理提示在「旧 CLI 缺失/损坏」的机器上依然可直接执行（或自动回退到伞包内置 onenat-cli）
- [ ] #2 PI / ZCode 解绑路径语义一致：均完成服务端吊销，或明确说明本地清除即足够；输出不再出现不对称
- [ ] #3 legacy relay.json 可通过官方命令清理，无需用户手工删除状态目录
<!-- AC:END -->
