---
id: task-3
title: 'BUG: setup/一键安装不检测其他 npm prefix 下的旧版 agent-web-service 安装，卸载伞包后残留引擎包与 *-onenat 软链导致损坏 CLI'
status: To Do
assignee:
created_date: '2026-12-22T10:23:47Z'
updated_date: '2026-12-22T10:23:47Z'
labels:
  - bug
  - installer
dependencies:
type: bug
ordinal: 3000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
环境：macOS。机器上曾并存两份 agent-web-service 安装：
- /usr/local（npm prefix -g 默认位置，旧 v0.3.0，历史上用 sudo npm install -g 安装）；
- ~/.local（install.sh 安装位置，v0.4.6，launchd 注册与 PATH 实际解析均指向这里）。

现象 1：agent-web-service setup / status / 一键安装脚本均不检测、不提示其他 prefix 下存在旧版安装。用户无从知道机器上有两套；哪份生效完全取决于 PATH 顺序，launchd 注册与 CLI 解析可能分属不同 prefix，存在版本混淆风险。

现象 2：在 /usr/local 用 npm uninstall -g agent-web-service 清理旧版伞包后（removed 6 packages），同年代独立安装的旧引擎包（claude-code-web-service、pi-web-service）及 /usr/local/bin/{pi-onenat, claude-code-onenat} 软链仍残留；其中 pi-web-service 不完整（缺 vendor/security-node/node-security.js），pi-onenat / claude-code-onenat 一运行即损坏——这正是 status legacy oneNat 清理提示指向坏命令的直接根源（见另一条 BUG）。

建议：
1. setup 时检测其他 prefix 的 agent-web-service 安装（对比 npm prefix -g 与实际安装路径 / which -a agent-web-service），给出警告或引导清理；
2. --uninstall / 迁移流程连带清理旧引擎包与 *-onenat 软链；
3. install.sh 安装前检查其他 prefix 的同名安装并提示先清理。
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 setup 能检测并警告（或引导清理）其他 npm prefix 下的 agent-web-service 安装
- [ ] #2 卸载伞包时连带清理其引入的引擎包与 *-onenat 软链，或明确提示残留清单
- [ ] #3 install.sh 安装前检测其他 prefix 的旧安装并提示先清理
<!-- AC:END -->
