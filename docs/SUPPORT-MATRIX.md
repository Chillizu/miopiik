# MiOpIIk Agent 兼容性

| 项目 | 支持范围 |
|---|---|
| 包 | `miopiik-dsh` 0.3.1 |
| 运行环境 | DSH Web，以 `0.2.1-rc.5` 为验证基线。Node.js ≥ 23.6 |
| 依赖 | 无宿主补丁依赖。IUI 可独立安装 |
| 安装 | npm、GitHub tarball、DSH Discover 或本地 checkout。安装后重启 profile |
| 数据 | 工作区 JSONL 账本中的对话未脱敏。只读回放历史展示记录 |

共享任务板取决于 DSH Lead 会籍。普通会话可在子会话和流水中查看执行。已审通过的折叠保留在账本中，宿主当前缺少写入已审档案的契约。启用对话编译与后台任务会产生额外模型调用。
