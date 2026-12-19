# Pi Extensions

每个可独立加载的 Pi 扩展使用一个顶层目录。进入相应目录可查看用途和命令。

| 扩展 | 用途 | 常用入口 |
| --- | --- | --- |
| [Remote Workspace](./pi-remote-workspace/) | 在本地运行 Pi，通过 SSH 读写远端项目、执行命令和管理会话上下文 | `piw`、`/ws`、`/ctx` |
| [Recall](./pi-recall/) | 在终端内搜索和翻阅当前会话分支的历史消息 | `/recall` |

Remote Workspace 内置上下文管理、项目记忆和日志折叠。Recall 是独立扩展，可单独使用。
