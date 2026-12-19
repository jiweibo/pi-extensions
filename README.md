# Pi Extensions

| 扩展 | 用途 | 命令 |
| --- | --- | --- |
| [Exit](./pi-exit/) | 正常退出 Pi，保留原生 `/quit` | `/exit` |
| [Recall](./pi-recall/) | 搜索和翻阅当前会话分支里的消息与工具结果 | `/recall` |
| [Remote Workspace](./pi-remote-workspace/) | 通过 SSH 操作远端项目，切换工作区并恢复各自的会话 | `piw`、`/ws`、`/exit` |

## 用 curl 按需安装

macOS 和 Linux 可直接复制所需扩展的命令，无需 Git 或 npm install。以下命令固定到已验证的提交。可先查看 [Exit 和 Recall 源码](https://github.com/jiweibo/pi-extensions/tree/6b67356b11930e3fa72d395aaa8abb6926cabd8a) 和 [Remote Workspace 0.3.0 源码](https://github.com/jiweibo/pi-extensions/tree/286aed55fc75e3f9909ca6eed2ce9c75cfb99bba/pi-remote-workspace) 再安装。

### Exit

在普通 Pi 中增加 `/exit`。`piw` 0.2.1 起已内置该命令。

```bash
dir="$HOME/.pi/agent/extensions/pi-exit"
curl -fsSL --create-dirs \
  https://raw.githubusercontent.com/jiweibo/pi-extensions/6b67356b11930e3fa72d395aaa8abb6926cabd8a/pi-exit/index.ts \
  -o "$dir/index.ts.part" && mv -i "$dir/index.ts.part" "$dir/index.ts"
```

### Recall

在普通 Pi 中增加 `/recall` 和 `/recall --tools`。

```bash
dir="$HOME/.pi/agent/extensions/pi-recall"
curl -fsSL --create-dirs \
  https://raw.githubusercontent.com/jiweibo/pi-extensions/6b67356b11930e3fa72d395aaa8abb6926cabd8a/pi-recall/index.ts \
  -o "$dir/index.ts.part" && mv -i "$dir/index.ts.part" "$dir/index.ts"
```

安装 Exit 或 Recall 后，在 Pi 中执行 `/reload` 或重启。下载成功才会替换入口，已有 `index.ts` 时 `mv -i` 会先询问。若原来用的是 `~/.pi/agent/extensions/pi-recall.ts` 等同名单文件，请先将旧版移出扩展目录，避免命令注册两次。

要跟踪最新代码，可将上面两个单文件地址中的提交号换成 `main`。卸载时移走对应的 `index.ts`，再执行 `/reload`。

### Remote Workspace

0.3.0 专注于远端文件、命令和工作区切换。运行 `piw` 后用 `/ws` 选择项目，切回时继续该项目的对话。下面的命令只解压远程工作区目录并运行其[安装脚本](https://github.com/jiweibo/pi-extensions/blob/286aed55fc75e3f9909ca6eed2ce9c75cfb99bba/pi-remote-workspace/install.sh)。不会将远程工具放入全局扩展目录。

```bash
(
  set -e
  ref=286aed55fc75e3f9909ca6eed2ce9c75cfb99bba
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL "https://codeload.github.com/jiweibo/pi-extensions/tar.gz/$ref" -o "$tmp/repo.tar.gz"
  tar -xzf "$tmp/repo.tar.gz" -C "$tmp" "pi-extensions-$ref/pi-remote-workspace"
  sh "$tmp/pi-extensions-$ref/pi-remote-workspace/install.sh"
)
```

安装后执行 `export PATH="$HOME/.local/bin:$PATH"` 和 `piw --list`。首次连接前，请按 [Remote Workspace 配置说明](./pi-remote-workspace/README.md) 修改 `~/.config/pi-remote/workspaces.json`。升级前退出 `piw`，重新安装后原配置和会话目录保持不变。旧版后台进程请登录服务器管理。

## 从 Git 仓库安装

已在 Pi 1.10.0 上测试。安装前请确保终端可以运行 `pi`。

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

### 从本地源码安装 Remote Workspace

`piw` 使用独立启动器和工作区配置。请在仓库根目录运行专用安装脚本，避免把远程文件工具加载到常规 Pi 会话。

```bash
sh pi-remote-workspace/install.sh
export PATH="$HOME/.local/bin:$PATH"
piw --list
```

首次连接前，请按 [安装与配置说明](./pi-remote-workspace/README.md) 修改 `~/.config/pi-remote/workspaces.json`。已有用户更新仓库后重跑专用安装脚本即可。`piw` 从 0.2.1 开始内置 `/exit`，仍会关闭全局扩展的自动加载。
