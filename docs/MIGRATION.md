# MiOpIIk Agent 迁移

`miopiik-dsh` 从本仓库的同名子目录移到根目录。发布标签 `miopiik-agent-v…` 保留。表现层已迁到独立的 [MiOpIIk IUI 仓库](https://github.com/Chillizu/miopiik-iui)。

如果 DSH profile 指向旧的本地 `miopiik-dsh/` 子目录，将其改成现有仓库根目录的绝对路径，或安装对应发布包，再重启 profile。历史工作区账本沿用原路径和文件格式。历史 `widgets.jsonl` 由 IUI 只读回放。
