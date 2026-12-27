<!-- 本文件由 scripts/import-plugins.mjs 自动生成与更新；请勿手改，重跑导入即可刷新。 -->

# PROVENANCE — 各包来源与导入记录

发布时的溯源性依据：合并项目里 packages/<包> 的内容 = 下表对应来源仓库在「来源 HEAD」提交时的内容
（worktree 模式还包含该时点工作区里未被 gitignore 的未跟踪文件；archive 模式只含已提交内容）。
「来源工作区」= 导入时来源仓库 git status --porcelain 是否非空（dirty 即含未提交改动）。

| 包目录 | 包名 | 版本 | 来源仓库 | 导入模式 | 来源 HEAD | 来源工作区 | 导入时间（UTC） |
| --- | --- | --- | --- | --- | --- | --- | --- |
| packages/zcode-web-service | zcode-web-service | 0.4.0 | https://github.com/toddpan/zcode-web-service.git | archive（git archive HEAD） | 9797753c1205d803d5fe19df59e146b199f151b3 | n/a（archive 只取 HEAD） | 2026-12-16T22:47:11Z |
| packages/claude-code-web-service | claude-code-web-service | 0.3.0 | https://github.com/toddpan/claude-code-web-service.git | archive（git archive HEAD） | a8323ede825d7584fe9a1243414d878f273e6502 | n/a（archive 只取 HEAD） | 2026-12-16T22:47:11Z |
| packages/dsh-web-service | dsh-web-service | 0.10.4 | https://github.com/toddpan/dsh-webapi.git | archive（git archive HEAD） | 65bc44824ffa609f4d52060db0ec50da9cffa462 | n/a（archive 只取 HEAD） | 2026-12-16T22:47:11Z |
| packages/codex-web-service | codex-web-service | 0.1.0 | https://github.com/toddpan/codex-web-service.git | archive（git archive HEAD） | 2daa5ecba2f8cce7d7c9ec06db05ca81ad46da17 | n/a（archive 只取 HEAD） | 2026-12-16T22:47:11Z |
| packages/pi-web-service | pi-web-service | 0.4.0 | https://github.com/toddpan/pi-web-service.git | archive（git archive HEAD） | a2492b1a780630f25e3b8dd3b218dcdce7f0b3b4 | n/a（archive 只取 HEAD） | 2026-12-17T02:43:47Z |
| packages/opencode-web-service | opencode-web-service | 0.1.0 | git+https://github.com/toddpan/opencode-web-service.git | archive（git archive HEAD） | d2eadada19fb14b72b7f4c46487756057526ce0a | n/a（archive 只取 HEAD） | 2026-12-17T04:37:21Z |
| packages/opencode-cli-web-service | opencode-cli-web-service | 0.1.0 | https://github.com/toddpan/opencode-web-service.git | archive（git archive HEAD） | 89fd414ed194eb3662c7064624c86eb9b791ca2d | n/a（archive 只取 HEAD） | 2026-12-17T05:36:16Z |
| packages/antigravity-web-service | antigravity-web-service | 0.1.0 | 本仓库直建（非外部导入） | n/a | HEAD | n/a | 2026-12-27T00:00:00Z |
