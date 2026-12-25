# Pi Recall

输入 `/recall` 回看当前会话分支，按 **Tab** 搜索自己问过的问题，再按 **Enter** 查看对应回答。即使回答里没有搜索词，也能找到它。回看页会临时占满当前终端窗格，普通模式和全屏模式都可用，无需依赖终端或 tmux 的滚动历史。按 Ctrl+C 可随时退出回看。

## 安装

以下命令可以首次安装，也可以更新已有版本。默认安装到 `~/.pi/agent/extensions/pi-recall/index.ts`。如果之前安装的是单文件 `pi-recall.ts`，则更新原文件。出现覆盖提示时，确认没有需要保留的本地修改再输入 `y`。

```bash
(
  set -eu
  base="$HOME/.pi/agent/extensions/pi-recall"
  target="$base/index.ts"
  if [ -f "$base.ts" ]; then
    if [ -e "$target" ]; then echo "检测到两份 Recall，请先移走旧副本。" >&2; exit 1; fi
    target="$base.ts"
  fi
  mkdir -p "$(dirname "$target")"
  tmp=$(mktemp "$target.XXXXXX")
  trap 'rm -f "$tmp"' EXIT
  curl -fsSL https://raw.githubusercontent.com/jiweibo/pi-extensions/2a4543f372b75d703778c8879cdb6f770e1c4e6b/pi-recall/index.ts -o "$tmp"
  mv -i "$tmp" "$target"
)
```

已有源码时，也可以在仓库根目录执行以下命令首次安装。脚本会保留内容不同的已有文件，升级请用上面的命令。

```bash
sh install.sh pi-recall
```

重启 Pi 或执行 `/reload`。卸载时移走对应的入口文件并重新加载。请只保留一份 Recall，避免同名命令重复注册。与 [Remote Workspace](../pi-remote-workspace/) 一起使用时，Recall 只回看当前工作区的当前会话分支。

临时试用可以在仓库根目录执行 `pi --no-extensions -e ./pi-recall/index.ts`。

## 使用

### 从提问找回答

例如，想回看“GDN 数值为什么跳变”的回答，打开 `/recall`，按 Tab，输入 `跳变`，用 ↑ / ↓ 选中提问，按 Enter 即可。若已用 `/recall 跳变` 找到标有“用户”的消息，直接按 Enter 即可查看回答。

| 所在页面 | 按键 | 操作 |
| --- | --- | --- |
| 消息回看 | Tab | 打开提问列表，首次打开时带入命令里的关键词 |
| 提问列表 | 直接输入 / Ctrl+U | 实时筛选提问 / 清空搜索，字母 `q` 也可输入 |
| 提问列表 | ↑ / ↓ 或 PgUp / PgDn | 选择提问或翻页，最近的提问排在最前 |
| 提问列表 | Enter | 查看本轮回答 |
| 回答 | ← / → | 查看筛选结果中更早或更新一轮的回答 |
| 回答 | Esc | 返回提问列表，保留搜索词和选中位置 |
| 提问列表 | Esc 或 Tab | 返回原消息和阅读位置 |

每条用户消息开启一轮。回答页显示下一条用户消息之前最后一条正常完成的助手文本，跳过工具调用和中间进度。该轮未完成或已中断时显示“暂无完整回答”。相同的提问会按轮次分别列出。列表只收录有文字的提问，即使使用 `--tools` 也不会加入工具结果。

### 回看单条消息

| 命令 | 用途 |
| --- | --- |
| `/recall` | 从最近的消息开始回看用户和助手的对话 |
| `/recall 关键词` | 查找包含关键词的消息 |
| `/recall --tools 关键词` | 同时查找已记录的 Shell 命令、输出和工具结果文本 |

顶部显示当前消息序号、角色和关键词。匹配行左侧标有 `▸`，长消息右侧有滚动条。窄窗口会精简底部快捷键提示，所有按键仍可用。回答页也支持滚动、翻页和 Markdown 切换。

| 按键 | 操作 |
| --- | --- |
| ← / → | 上一条更早的消息 / 下一条更新的消息 |
| ↑ / ↓ | 按行滚动 |
| PgUp / PgDn | 翻页 |
| `g` / `G` | 跳到消息开头 / 结尾 |
| `m` | 切换助手回答的 Markdown 排版与原文 |
| Esc / `q` / Ctrl+C | 退出回看，恢复原界面 |

助手回答使用 Pi 自带的 Markdown 排版。匹配的链接地址或 Markdown 标记被排版隐藏时，自动显示原文。用户消息、Shell 输出和工具结果按原文显示。

回看只读取当前分支已有的文本，不调用模型，不写入新的对话消息。

退出 Recall 后，Pi 仍停留在原来的会话。此时执行 `/obsidian` 保存的是当前分支最近一次完整的助手回答，Recall 中正在浏览的历史消息不会被自动改写或保存。

## 运行交互测试

已在 Node.js 24 和 Pi 1.10.0 上验证。在安装了 Pi 的 macOS 或 Linux 环境中，从仓库根目录运行。需要 Python 3 和 pexpect。测试会创建临时用户目录与合成会话，不请求模型。

```bash
python3 -m venv .venv
.venv/bin/python -m pip install pexpect
.venv/bin/python pi-recall/tests/test_ui.py fullscreen
.venv/bin/python pi-recall/tests/test_ui.py regular
```

交互测试覆盖中英文搜索、提问筛选、从用户消息直接打开回答、未完成提示、逐级返回、Markdown 切换、翻页、跳转、终端尺寸变化、退出和工具输出过滤。

以下测试使用 Pi 的界面合成函数检查每行的占用宽度，覆盖长消息切换到短消息、空白行、窄窗和中文字符。依赖安装在临时目录中。

```bash
(
  set -eu
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  mkdir "$tmp/tests"
  cp pi-recall/index.ts "$tmp/"
  cp pi-recall/tests/view.test.mjs "$tmp/tests/"
  cd "$tmp"
  echo '{"type":"module","private":true}' > package.json
  npm install --ignore-scripts --no-audit --no-fund --no-save \
    @earendil-works/pi-coding-agent@1.10.0 @earendil-works/pi-tui@1.10.0
  node --test tests/view.test.mjs
)
```

[返回扩展列表](../README.md)
