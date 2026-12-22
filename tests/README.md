# MacBook 集成验收

从仓库根目录以普通用户运行。建议 Node.js 24、npm、Python 3.11 或 3.12（含 venv 和 pip）、Git、OpenSSH 客户端、Bash 和 tmux 3.3+。不需要启动远程登录、Pi 全局安装、Obsidian 或已登录的模型账号。

```bash
python3 -I tests/acceptance.py --setup --report "pi-acceptance-$(date +%Y%m%d-%H%M%S).json"
```

`--setup` 仅在准备阶段访问 npm 和 PyPI，按仓库锁文件执行 `npm ci --ignore-scripts`，在临时虚拟环境安装 pexpect 4.9.0 和 AsyncSSH 2.25.0。依赖和工作目录随本次运行删除。网络受限时，可以预先在 `pi-remote-workspace` 装好锁定的开发依赖，使用已安装上述两个包的 Python，去掉 `--setup` 离线执行。验收过程仅使用本机回环地址。

```bash
python3 -I tests/acceptance.py --report "pi-offline-$(date +%Y%m%d-%H%M%S).json"
```

如需单独检查报告判定逻辑，运行 `python3 -B tests/test_acceptance.py`。报告以独占方式新建，保留以往结果。不要加 `sudo` 或 Python 的 `-O`。

## 报告判读

| 总状态 | 退出码 | 判定 |
| --- | --- | --- |
| PASS | 0 | 两组类型检查、两组单测和六组终端场景全部通过 |
| FAIL | 1 | 断言、执行、超时或准备失败。先查 JSON 里首个失败的阶段，再看终端诊断 |
| SKIP | 2 | 没有失败，但依赖或环境限制使部分场景无法运行。缺 tmux 或禁止 Unix socket 时，仍跑两种 PTY |

退出码表适用于生成了报告的运行。参数错误也可能返回 2。每条 `results` 记录对应一组检查。单测的用例计数与 `stages` 子步骤不重复计入汇总。同组前序步骤失败后，尚未执行的步骤为 SKIP。检查 `environment.system` 是否为 Darwin，确认报告出自 macOS。

| 场景 | 关键证据 |
| --- | --- |
| pty / fullscreen / tmux | 普通深色 PTY、全屏浅色 PTY、独立 tmux 全屏窗格。三组均运行下述两套交互测试。tmux 使用私有 socket 和空配置，检查窗格可见文本以及 Pi 原始样式 |
| workspace / sessions | 本地 → A → B → A → 本地。检查规则、记忆、补全、工具落盘、模型历史与工作目录。重启 `pi -c`，执行 `/ws --new`、`/ws a --new` 和 `/ws a --resume`，选择 A 后再次确认远端目录 |
| host-key / idle-recovery | 移走临时 known_hosts 后命令不得落到本地。将 B 改到无监听的回环端口，等待底栏显示网络异常。还原端口，等待底栏自动恢复后才输入命令确认仍在 B。两轮探测约需 30 秒 |
| reload / esc-manual / esc-model / exit | 绑定改变时拒绝执行，修复并重载。两种 Bash 入口各按一次 Esc，5 秒内验证 TERM 标记和进程组内两个 PID 的状态。忽略 TERM 的子进程也必须停止，再发命令仍可用 |
| local-log / remote-log | 模拟本地 CLI 返回有效 Vault，但 eval 失败。取消时不写文件。确认后仅在本地测试库生成 Pi/demo/Chat.md，校验工作区和本轮问答，排除本地旧对话、规则、记忆和 Bash 输出 |
| summary-privacy-exit | 显式目标跳过 eval，检查笔记名与目录不进入总结请求。取消、截断均不保存。Pi 应正常退出 |

## 隔离边界

- 使用仓库的安装脚本和真实 Pi。每个交互场景都有独立 HOME、合成会话、临时工作区和本地模型服务。子进程只接收指定的环境变量，不继承 SSH agent、API Key、个人 Pi 路径或已有 tmux 连接。
- OpenSSH 通过 `-F` 使用临时配置，仅连接 127.0.0.1 上的 AsyncSSH 服务。密钥每次生成，服务端不加载登录配置。测试执行真实 worker 和 Bash，断线通过切换到保留端口触发。原有 Linux sshd 入口保留。
- 模拟 Obsidian CLI 由 `OBSIDIAN_CLI` 显式指定，防止走到真实应用。测试覆盖扩展行为，无法验证桌面应用注册、真实笔记库或个人 SSH 跳板机。普通终端使用伪终端，未操控 Terminal.app 或 iTerm2 窗口。
