# Pi Recall

在 Pi 交互终端中按关键词搜索当前会话分支的历史消息。结果在独立浮层中展示，不依赖终端或 tmux 的滚动历史。

## 安装

已在 Node.js 24 和 Pi 1.10.0 上验证。准备好 Pi 后，在仓库根目录运行以下命令即可临时加载。

```bash
pi --no-extensions -e ./pi-recall/index.ts
```

如需在常规 Pi 中自动加载，可从仓库根目录复制入口到个人扩展目录。已经使用旧版单文件 `pi-recall.ts` 时，请仅保留一份，避免重复注册命令。

```bash
mkdir -p "$HOME/.pi/agent/extensions/pi-recall"
cp -i pi-recall/index.ts "$HOME/.pi/agent/extensions/pi-recall/index.ts"
```

重启 Pi 或执行 `/reload`。卸载时移除上面复制的入口文件并重启。Remote Workspace 的 `piw` 启动器会关闭其他扩展的自动加载，远程会话中可用 `/ctx logs` 和 `/ctx raw ID` 回看折叠的工具结果。

## 使用

| 命令 | 用途 |
| --- | --- |
| `/recall` | 从最近的消息开始回看用户和助手的对话 |
| `/recall 关键词` | 查找包含关键词的消息 |
| `/recall --tools 关键词` | 同时查找已记录的 Shell 命令、输出和工具结果文本 |

用左右方向键切换匹配消息，上下方向键滚动，PgUp 和 PgDn 翻页，`g` 和 `G` 跳到首尾，Esc 或 `q` 退出。

回看只读取当前分支已有的文本，不调用模型，不写入新的对话消息。

## 运行交互测试

在安装了 Pi 的 macOS 或 Linux 环境中，从仓库根目录运行。需要 Python 3 和 pexpect。测试会创建临时用户目录与合成会话，不请求模型。

```bash
python3 -m venv .venv
.venv/bin/python -m pip install pexpect
.venv/bin/python pi-recall/tests/test_ui.py fullscreen
.venv/bin/python pi-recall/tests/test_ui.py regular
```

测试覆盖中英文搜索、翻页、跳转、终端尺寸变化、两种退出方式和工具输出过滤。

[返回扩展列表](../README.md)
