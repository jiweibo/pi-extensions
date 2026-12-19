# Pi Remote Workspace 0.3.0

本地运行 Pi，通过 SSH 读写远端项目、执行命令。输入 `/ws` 切换项目，回来时继续原来的对话。远端无需安装 Pi。

## 安装和配置

本机需要 Pi、OpenSSH 和 Node.js 22.19+ LTS 或 24+，远端需要 Python 3 和 Bash。已用 Pi 1.10.0 验证。先确认 SSH 别名可以免交互登录，已核验服务器主机密钥。

可用 [curl 直接安装](../README.md#remote-workspace)，或从仓库根目录执行以下命令。

```bash
sh pi-remote-workspace/install.sh
export PATH="$HOME/.local/bin:$PATH"
```

编辑本机 `~/.config/pi-remote/workspaces.json`。把 `dev` 替换为自己的 SSH 别名，`root` 指向已有的远端目录。

```json
{
  "defaultProject": "api",
  "projects": {
    "api": { "host": "dev", "root": "/workspace/api" },
    "web": { "host": "dev", "root": "/workspace/web" }
  }
}
```

```bash
piw --list
piw --doctor --project api
piw
```

进入 Pi 后先用 `!hostname` 和 `!pwd` 核对目标。`read`、`write`、`edit`、`bash`、`!` 和 `@` 路径补全均指向远端。每条命令启动独立 Shell，跨命令不保留 `cd` 和 `export`。

## 切换上下文

| 操作 | 效果 |
| --- | --- |
| `/ws` 或 `/ws web` | 空闲时选择工作区，或直接切换到 web |
| `/ws api` | 切回 api，恢复 api 最近的对话，重新读取项目根目录的 `AGENTS.md` |
| `piw -p web` | 从终端直接进入 web，继续最近一次会话 |
| `piw -p web --new` 或 `piw -p web -r` | 新建会话，或在该项目内选择历史会话 |
| `/exit` 或 `/quit` | 退出 Pi |
| `piw --local` | 在当前目录运行常规 Pi |

切换时启动器退出当前 Pi，再启动目标项目的 Pi。未发送的草稿不会随之迁移。项目名、SSH 别名和远端路径共同决定本地会话目录 `~/.pi/rw/<项目名>-<摘要>/sessions/`。要找回旧会话请保持这三项不变。项目之间不共享聊天记录。会话历史、分支和压缩由 Pi 原生管理。

## 连接和权限

- 端口、密钥和跳板机放在 `~/.ssh/config`。默认开启 SSH 连接复用，必要时可在配置顶层设置 `"multiplex": false`。连接失败时不会改在本机执行远端命令。
- 项目默认读取远端根目录的 `AGENTS.md`，仅对可信目录开启。项目内设置 `"agents": false` 可禁用。已有 `conda` 配置的项目仍按原配置激活环境。
- 远程模式关闭其他扩展的自动加载。文件工具限制在项目目录内，Bash 拥有该 SSH 账户的权限。项目规则、代码和命令输出可能发送给本机 Pi 使用的模型服务。

## 从旧版升级

退出 `piw` 后重新安装，原配置和会话目录保持不变。旧的设备轮询配置会被忽略。新版不再管理后台任务、不查询 Git 版本，也不再注入固定项、项目记忆或改写工具输出。升级不会停止以前提交的远程进程，也不会删除旧记录和日志。若仍有后台任务，请先在原版中核对，或登录服务器管理。

[回归测试](./TESTING.md) · [官方 SSH 示例](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/extensions/ssh.ts) · [返回扩展列表](../README.md)
