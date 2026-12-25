# Pi Extensions

点击扩展名称查看安装说明和用法。

| 扩展 | 功能 | 常用命令 |
| --- | --- | --- |
| [pi-exit](./pi-exit/) | 正常退出 Pi | `/exit` |
| [pi-btw](./pi-btw/) | 全屏临时问答，支持找回最近回答，不写入主会话 | `/btw 问题`、`/btw --last`、`/btw --no-context 问题` |
| [pi-recall](./pi-recall/) | 全屏搜索并回看当前会话的消息和工具结果 | `/recall` |
| [pi-remote-workspace](./pi-remote-workspace/) | 通过 SSH 开发，自动发现用户 Skill，按完整命令授权本机 CLI | `/ws`、`/ws permissions` |
| [pi-obsidian](./pi-obsidian/) | 保存到本地 Obsidian，默认[推荐目录并确认](./pi-obsidian/README.md#选择保存目录) | `/obsidian`、`/obsidian --summary`、`/obsidian --to 目录` |

[MacBook 一键集成验收、持续集成与报告说明](./tests/README.md)

## 从仓库安装

```bash
git clone --depth 1 https://github.com/jiweibo/pi-extensions.git
cd pi-extensions
sh install.sh
```

默认安装全部扩展到 `~/.pi/agent/extensions/`。如需单独安装，将最后一行改为 `sh install.sh 扩展名`，例如 `sh install.sh pi-remote-workspace`。

脚本默认不会覆盖内容不同的已有文件。确认要覆盖当前版本时，在扩展名之前加 `--force`，例如 `sh install.sh --force pi-remote-workspace`。不指定扩展名时，`sh install.sh --force` 会覆盖全部扩展的普通文件。`--force` 仍会拒绝符号链接、目录和其他非普通文件，避免误删用户路径。

安装后启动 `pi` 或执行 `/reload`。远程开发前请先[配置工作区](./pi-remote-workspace/README.md#配置)，使用 Obsidian 扩展前请先[安装并启用 Obsidian CLI](./pi-obsidian/README.md#配置)。
