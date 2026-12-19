# Pi Extensions

| 扩展 | 用途 | 命令 |
| --- | --- | --- |
| [Exit](./pi-exit/) | 正常退出 Pi，保留原生 `/quit` | `/exit` |
| [Recall](./pi-recall/) | 搜索和翻阅当前会话分支里的消息与工具结果 | `/recall` |
| [Remote Workspace](./pi-remote-workspace/) | 通过 SSH 操作远端项目、管理任务和会话上下文 | `piw`、`/ws`、`/ctx`、`/exit` |

## 快速安装到默认 Pi 扩展目录

适用于 macOS 和 Linux，已在 Pi 1.10.0 上测试。安装前请确保终端可以运行 `pi`。

首次下载并安装 Exit 和 Recall，可直接执行以下命令。

```bash
git clone --depth 1 https://github.com/jiweibo/pi-extensions.git && sh pi-extensions/install.sh
```

已有仓库时，在仓库根目录执行 `sh install.sh`。也可以单独安装其中一个。

| 只安装 | 在仓库根目录执行 | 默认安装位置 |
| --- | --- | --- |
| Exit | `sh install.sh pi-exit` | `~/.pi/agent/extensions/pi-exit/index.ts` |
| Recall | `sh install.sh pi-recall` | `~/.pi/agent/extensions/pi-recall/index.ts` |

在正在运行的 Pi 中输入 `/reload`，或重启 Pi。用 `/recall` 打开历史，按 Esc 返回，再输入 `/exit` 退出。

脚本只复制扩展入口，不需要 sudo 或 npm install。重复安装相同内容会跳过，包括已有的同名单文件版本。如果目标文件内容不同，脚本会停止，先把旧文件备份到扩展目录外再安装。卸载时移走对应的入口文件并重新加载。

## 安装 Remote Workspace

`piw` 使用独立启动器和工作区配置。请在仓库根目录运行专用安装脚本，避免把远程文件工具加载到常规 Pi 会话。

```bash
sh pi-remote-workspace/install.sh
export PATH="$HOME/.local/bin:$PATH"
piw --list
```

首次连接前，请按 [安装与配置说明](./pi-remote-workspace/README.md) 修改 `~/.config/pi-remote/workspaces.json`。已有用户更新仓库后重跑专用安装脚本即可。`piw` 从 0.2.1 开始内置 `/exit`，仍会关闭全局扩展的自动加载。
