# Pi Remote Workspace 0.4.0

在本机运行 `pi`，用 `/ws` 切换本地和 SSH 项目。每个工作区使用自己的 Pi 会话。切换时不重启 Pi 进程。

## 安装

本机需要 Pi 和 OpenSSH。服务器需要 Python 3 和 Bash，无需安装 Pi 或常驻服务。扩展在 Pi 1.10.0 上测试。

[用 curl 直接安装](../README.md#remote-workspace)，或在已克隆的仓库根目录执行以下命令。

```bash
sh install.sh pi-remote-workspace
```

脚本将 `index.ts`、`transport.ts`、`worker.py` 放入 `~/.pi/agent/extensions/pi-remote-workspace/`。无需修改 PATH 或安装 npm 依赖。运行中的 Pi 可执行 `/reload`。

## 配置

先在 `~/.ssh/config` 设置 SSH 别名、端口、身份文件、跳板机或连接复用。手动连接一次，核对主机密钥，并确认可以免交互执行命令。

```bash
ssh dev-server
# 退出 SSH 后在本机验证
ssh -o BatchMode=yes dev-server 'command -v python3 && command -v bash && cd /workspace/vllm && pwd'
```

在本机创建 `~/.pi/agent/workspaces.json`，将示例中的主机和目录换成你的实际值。使用自定义 Pi agent 目录时，将配置放在该目录下。

```json
{
  "vllm": { "host": "dev-server", "root": "/workspace/vllm" },
  "mma":  { "host": "dev-server", "root": "/workspace/MMA" }
}
```

`host` 可填 SSH 别名或 `user@host`。`root` 必须是已有的远端项目绝对路径，不能是 `/`。工作区名称可用英文字母、数字、下划线、点和连字符，首字符须为字母、数字或下划线。`local` 保留给本地。未配置时可以正常使用本地 Pi。

## 日常使用

从常用的本地目录运行 `pi`。在 Pi 里逐行操作，等状态栏出现 `SSH vllm · dev-server` 后，再执行远程命令。

```text
/ws vllm
!hostname
!pwd
```

| 操作 | 效果 |
| --- | --- |
| `/ws` | 选择本地或已配置的工作区 |
| `/ws mma` | 检查 SSH 与项目目录，恢复该工作区最近的会话。首次进入时新建会话 |
| `/ws vllm` | 切回 vllm，继续原对话，重新读取项目根目录的 `AGENTS.md` |
| `/ws local` | 回到当前启动目录最近的本地会话。没有记录时新建 |
| `/quit` | 退出 Pi。另装 [Exit](../pi-exit/) 后也可以用 `/exit` |
| 在终端执行 `pi -c` | 从同一启动目录继续最近保存的 Pi 会话，包含远程工作区绑定 |

### 上下文如何切换

```mermaid
flowchart TD
    Start["/ws 选择目标"] --> Choice{"目标位置"}
    Choice -->|远端| SSH["验证 SSH 和项目目录"]
    SSH -->|失败| Stay["留在当前会话"]
    SSH -->|成功| Lookup["查找目标最近的 Pi 会话"]
    Choice -->|本地| Lookup
    Lookup -->|有记录| Resume["恢复对话"]
    Lookup -->|首次使用| Create["新建会话"]
    Resume --> Bind["按会话绑定工具和项目规则"]
    Create --> Bind
```

Pi 按本地启动目录保存历史。扩展在远程会话中记录工作区名、主机和目录，三项都相同才恢复该对话。Pi 原生管理历史、分支和压缩。刚切换但还没发送对话消息时，Pi 可能尚未保存新会话，`pi -c` 会继续上一份已保存的会话。`/ws` 需要支持持久化的交互终端，请在空闲时切换。

- **本地**会话使用原有工具。直接运行 `pi` 或使用 `/new` 新建无工作区标记的会话，默认在本地操作。
- **远程**会话的 `read`、`write`、`edit`、`bash`、`!` 和 `@` 路径补全指向远端。文件工具限制在项目内，Shell 具有该 SSH 账户的权限。每次命令启动独立 Bash，`cd` 和 `export` 只影响当前命令。
- **连接失败**时，远程操作不会自动改在本机执行。恢复会话时如出现 `SSH unavailable`，请检查连接和配置后执行 `/reload`，或用 `/ws local` 返回本地。若有意更改了目标，使用 `/ws 名称` 进入新目标。
- **扩展边界**。Pi 进程和其他扩展仍在本地运行。请勿同时加载其他接管相同工具或 `!` 的扩展。远端项目规则、代码和命令输出可能发送给所选模型服务，只连接可信项目。

## 更新和卸载

先在 Pi 中执行 `/ws local` 并退出。将 `~/.pi/agent/extensions/pi-remote-workspace/` 移到扩展目录外即完成卸载。更新时重新安装三个文件。配置与 Pi 会话保留。卸载或禁用扩展后，Pi 不会识别远程绑定，请勿在这种状态下续用远程会话执行命令。

[测试说明](./TESTING.md) · [配置示例](./workspaces.example.json) · [Pi 官方 SSH 示例](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/extensions/ssh.ts) · [返回扩展列表](../README.md)
