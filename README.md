# Pi Extensions

点击扩展名称查看安装说明和用法。

| 扩展 | 功能 | 常用命令 |
| --- | --- | --- |
| [pi-exit](./pi-exit/) | 正常退出 Pi | `/exit` |
| [pi-recall](./pi-recall/) | 全屏搜索并回看当前会话的消息和工具结果 | `/recall` |
| [pi-remote-workspace](./pi-remote-workspace/) | 通过 SSH 开发，切换工作区或新建会话 | `/ws`、`/ws --new` |
| [pi-obsidian](./pi-obsidian/) | 保存到本地 Obsidian，默认[推荐目录并确认](./pi-obsidian/README.md#选择保存目录) | `/obsidian`、`/obsidian --summary`、`/obsidian --to 目录` |

## 从仓库安装

```bash
git clone --depth 1 https://github.com/jiweibo/pi-extensions.git
cd pi-extensions
sh install.sh
```

默认安装全部扩展到 `~/.pi/agent/extensions/`。如需单独安装，将最后一行改为 `sh install.sh 扩展名`，例如 `sh install.sh pi-remote-workspace`。

安装后启动 `pi` 或执行 `/reload`。远程开发前请先[配置工作区](./pi-remote-workspace/README.md#配置)，保存笔记时建议[启用 Obsidian CLI](./pi-obsidian/README.md#配置)，也可以按扩展文档使用回退方式。
