---
id: task-1
title: 'BUG: scripts/install.sh 在任何 UTF-8 locale 下崩溃（$VAR 后紧跟全角字符被 set -u 判为未定义变量）'
status: Done
assignee: []
created_date: '2026-12-22T06:02:30Z'
updated_date: '2026-12-22T06:14:25Z'
labels:
  - bug
  - installer
  - locale
dependencies: []
type: bug
ordinal: 1000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
## 现象
agent-web-service 伞包一键安装器 scripts/install.sh 在 UTF-8 locale 环境下启动即崩：
`scripts/install.sh: 行 110: OS?: 未绑定的变量`（set -u 生效，安装器直接退出，官方推荐的 curl | bash 在线安装路径在 Mac/Linux 默认环境全部失败）。

## 根因
bash 在任何 UTF-8 locale（zh_CN / en_US / ja_JP 均复现）下，`$VAR` 后紧跟多字节全角字符（`（` `）` `，` `；`）时，会把全角字符的首字节并入变量名，即 `$OS（` 被解析为变量 `OS\xef\xbc\x88`，set -u 判为 unbound variable。仅 LC_ALL=C 下正常（高位字节不参与变量名解析）。最小复现：`bash -uc 'OS=x; echo "$OS（t）"'`。

## 影响面
全仓扫描（含 packages/* 各插件 install.sh）：仅伞包 scripts/install.sh 命中，共 8 处 / 6 行：89（$id（、$ENGINE_IDS））、110（$OS（、$SERVICE_KIND））、112（$PORT_OPT（）、180（$root（）、211（$port）、230（$port；）。

## 修复
8 处统一改为 `${VAR}<全角字符>` 显式定界；zh_CN.UTF-8 与 C locale 下 dry-run 验证通过。commit 63547db（main，已推送 origin）。

## 设备与系统环境（复现环境）
- 设备：MacBook Pro，Intel Core i7-4870HQ @ 2.50GHz，x86_64，主机名 panzujideMacBook-Pro.local
- 系统：macOS 11.7.11（Build 20G1443）
- shell：/bin/bash 3.2.57(1)-release 与 /usr/local/bin/bash 5.2.15(1)-release (x86_64-apple-darwin20.6.0) 均复现（与 bash 版本无关，属 UTF-8 locale 通病）
- locale：LANG=zh_CN.UTF-8（en_US.UTF-8 / ja_JP.UTF-8 同样复现；C 正常）
- 运行时：Node v22.23.5 / npm 10.9.9
- 仓库：github.com/toddpan/agent-web-service，伞包 v0.3.0（基线 commit 9ffb387），修复 commit 63547db

## 执行记录（2026-12-22，本机直接修复）
- 复现：/bin/bash 3.2.57 与 bash 5.2.15 在 zh_CN.UTF-8 / en_US.UTF-8 / ja_JP.UTF-8 下均报 `OS?: 未绑定的变量`；仅 C locale 正常。
- 修复：commit 63547db（github.com/toddpan/agent-web-service main，已推送 origin）：scripts/install.sh 6 行 8 处 `$VAR<全角字符>` → `${VAR}<全角字符>`。
- 验证：zh_CN.UTF-8（默认环境，无需 LC_ALL=C）与 C locale 下 `bash scripts/install.sh --engine pi,claude-code --dry-run` 均正常输出计划。
- 扫描：全仓 *.sh（含 packages/*）perl 扫描 `$VAR[高位字节]` 模式，修复后 0 残留；各插件自带安装器本来干净。

## 临时绕过（修复前）
`LC_ALL=C bash scripts/install.sh ...`
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 复现确认：LANG=zh_CN.UTF-8 bash scripts/install.sh --engine pi --dry-run 修复前报「OS?: 未绑定的变量」并退出
- [x] #2 修复：scripts/install.sh 中 8 处 $VAR<全角字符>（行 89/110/112/180/211/230）改为 ${VAR}<全角字符>
- [x] #3 验证：zh_CN.UTF-8 与 C 两种 locale 下 --dry-run 均正常输出安装计划
- [x] #4 全仓 *.sh（含 packages/*）扫描无残留 $VAR<高位字节> 模式
<!-- AC:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
复验（2026-12-22, Linux bash 5.2, en_US.UTF-8）: ① Linux 下最小复现 bash -uc 'OS=x; echo "$OS（t）"' 不崩（解析器差异，macOS 专属），AC1 以 macOS 记录 + 9ffb387 静态确认（行110 $OS（） 为准；② 全部 8 处已花括号定界确认；③ zh_CN.UTF-8 与 C locale dry-run 退出码均 0；④ 补漏扫描发现 2 处报告外同类残留：scripts/install.sh:66 $1（ 与 packages/dsh-web-service/scripts/install-skill.sh:55 $1（，已补修为 ${1}（，commit 60e18e4 + b9f63e0（已推送），复扫残留=0。
<!-- SECTION:NOTES:END -->

## Final Summary

<!-- SECTION:FINAL_SUMMARY:BEGIN -->
修复完成并复验。原 8 处（行89/110/112/180/211/230，commit 63547db）+ 复扫补漏 2 处 $1（ 残留（commit 60e18e4, b9f63e0）均已改为 ${VAR}显式定界；zh_CN.UTF-8 / C 两 locale dry-run 与 --bogus-flag 错误路径验证通过，全仓 *.sh 残留扫描 0。共 3 个 commit 已推送 origin/main。
<!-- SECTION:FINAL_SUMMARY:END -->

### 2026-12-22T06:12:33Z 派发为任务
task-9ff78092 · mode=chat · 成员=0

### 2026-12-22T06:14:25Z 派发执行（成功）
任务 task-9ff78092 · 结果=成功
修复的提交 (63547db) 已经在当前工作区中。我来验证一下这四个验收项。在这个 Linux 环境中，`bash` 无法复现 macOS 的解析问题（这里最小复现脚本通过了）。我来用真实的修复前脚本和修复后脚本测试一下空运行（dry-runs），并进行残留扫描。Pre-fix (9ffb387) also runs on this Linux box — the parser bug is macOS-specific, so AC #1 stands confirmed only by the original macOS repro; statically the unbraced `$OS（` at line 110 of 9ffb387 is verified above. Now the residue scan (#4):发现了一个残留：第 66 行仍然有未加大括号的 `$1（` —— 仍然是一类相同的 bug（之前不在报告的 8 处列表中）。我来修复它：在 `packages/dsh-web-service/scripts/install-skill.sh:420` 
