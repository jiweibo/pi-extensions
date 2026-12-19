# Pi Extensions

三个扩展都由 Pi 原生加载。安装后直接运行 `pi`，已经打开的 Pi 可以执行 `/reload`。

| 扩展 | 用途 | 命令 |
| --- | --- | --- |
| [Exit](./pi-exit/) | 正常退出 Pi，保留原生 `/quit` | `/exit` |
| [Recall](./pi-recall/) | 搜索和翻阅当前会话分支里的消息与工具结果 | `/recall` |
| [Remote Workspace](./pi-remote-workspace/) | SSH 远程开发，切换工作区并恢复各自的会话 | `/ws` |

## 用 curl 按需安装

macOS 和 Linux 可直接复制所需扩展的命令，无需 Git、sudo 或 npm install。下方下载地址固定到指定提交。安装前可以查看 [Exit 和 Recall 源码](https://github.com/jiweibo/pi-extensions/tree/6b67356b11930e3fa72d395aaa8abb6926cabd8a) 和 [Remote Workspace 源码](https://github.com/jiweibo/pi-extensions/tree/95a465bf774bc49e69e26444d41639f50c37d0aa/pi-remote-workspace)。

### Exit

```bash
dir="$HOME/.pi/agent/extensions/pi-exit"
curl -fsSL --create-dirs \
  https://raw.githubusercontent.com/jiweibo/pi-extensions/6b67356b11930e3fa72d395aaa8abb6926cabd8a/pi-exit/index.ts \
  -o "$dir/index.ts.part" && mv -i "$dir/index.ts.part" "$dir/index.ts"
```

### Recall

```bash
dir="$HOME/.pi/agent/extensions/pi-recall"
curl -fsSL --create-dirs \
  https://raw.githubusercontent.com/jiweibo/pi-extensions/6b67356b11930e3fa72d395aaa8abb6926cabd8a/pi-recall/index.ts \
  -o "$dir/index.ts.part" && mv -i "$dir/index.ts.part" "$dir/index.ts"
```

### Remote Workspace

只下载三个运行时文件。全部下载成功后再安装，已存在的目标目录会保留。

```bash
(
  set -eu
  ref=95a465bf774bc49e69e26444d41639f50c37d0aa
  dir="$HOME/.pi/agent/extensions/pi-remote-workspace"
  if [ -e "$dir" ] || [ -L "$dir" ]; then echo "Already exists: $dir" >&2; exit 1; fi
  mkdir -p "$HOME/.pi/agent/extensions"
  tmp=$(mktemp -d "$HOME/.pi/agent/.remote.XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  for file in index.ts transport.ts worker.py; do
    curl -fsSL "https://raw.githubusercontent.com/jiweibo/pi-extensions/$ref/pi-remote-workspace/$file" -o "$tmp/$file"
  done
  mv "$tmp" "$dir"
)
```

编辑本机 `~/.pi/agent/workspaces.json`，将示例中的 SSH 别名和项目目录换成实际值。

```json
{
  "vllm": { "host": "dev-server", "root": "/workspace/vllm" },
  "mma":  { "host": "dev-server", "root": "/workspace/MMA" }
}
```

运行 `pi` 后输入 `/ws vllm`，看到状态栏显示 SSH 目标后用 `!pwd` 核对目录。`/ws` 打开选择列表，`/ws local` 返回本地。从同一目录运行 `pi -c` 可以继续最近保存的会话。[连接配置、会话切换与故障处理](./pi-remote-workspace/README.md)

## 从 Git 仓库安装

已用 Pi 1.10.0 验证。克隆仓库后按需安装。

```bash
git clone --depth 1 https://github.com/jiweibo/pi-extensions.git
cd pi-extensions
sh install.sh pi-remote-workspace
```

| 安装范围 | 在仓库根目录执行 |
| --- | --- |
| Exit | `sh install.sh pi-exit` |
| Recall | `sh install.sh pi-recall` |
| Remote Workspace | `sh install.sh pi-remote-workspace` |
| 三个扩展 | `sh install.sh` |

脚本只复制运行时文件到 `~/.pi/agent/extensions/<扩展名>/`，不会创建工作区配置或修改 PATH。重复安装相同内容会跳过。如果发现本地修改，脚本会在复制前停止。

更新或卸载时，先切回本地并退出 Pi，将对应的扩展目录移到 `extensions` 外。更新时重新安装即可。请避免同时保留同名的单文件和目录版扩展。
