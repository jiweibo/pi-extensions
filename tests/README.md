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

## 持续集成（GitHub Actions）

工作流：[Pi regression](../.github/workflows/acceptance.yml)。从 main 发起的 push、
以 main 为目标的 PR 中，只要存在非 Markdown/LICENSE 变更即触发（覆盖所有扩展、
安装脚本、锁文件、测试及工作流）；仅文档变更不消耗 runner。也可在 Actions → Pi regression
→ Run workflow 选择 `full`（默认）或 `quick`，首次合入 main 后手动入口才可用。

| Job | 内容 | 成功条件 |
| --- | --- | --- |
| Linux quick（Ubuntu 24.04） | 复用验收器执行两组类型检查、两组单元测试，另运行验收工具自身测试 | JSON 4 PASS、0 FAIL、0 SKIP，工具自测全部通过 |
| macOS ARM64 full（macos-26） | Linux 成功后才运行；两组类型检查、两组单测，以及普通 PTY/全屏 PTY/真实 tmux 各两套交互测试 | JSON 10 PASS、0 FAIL、0 SKIP |

快速模式不创建 Python venv、不安装 pexpect/AsyncSSH、不检查 tmux 或执行交互场景；
有意未选中的六组场景不是 SKIP。完整模式保持原有默认语义。JSON 新增
`environment.profile` 和 `environment.expected_cases`；缺失/重复/意外的检查组均判 FAIL。
任一 FAIL 或 SKIP 均返回非零，CI 不使用 continue-on-error，不会把环境不足当作成功。
如果 Linux 失败、手动选择 quick、或运行被取消，macOS Job 未运行不等于完整验收通过。

每次验收正常结束（含测试失败、依赖缺失和 SKIP）均生成独立 JSON。
Actions 以 run ID 和 attempt 区分 artifact，保留 14 天；在失败后亦尝试上传，
缺失 JSON 会使上传步骤失败。runner 崩溃、取消、尚未开始或超时强制终止时可能没有报告，
应查看 Job 的结论和终端诊断，不可视为通过。报告中的 commit 是实际 checkout 的 SHA
（PR 默认是 GitHub 测试合并提交），并记录系统、架构与依赖版本。

成本控制：无定时任务、同一 ref 的新运行取消旧运行、Linux 先过滤问题、仅需要时安装 tmux、
快速模式可独立手动触发、Linux 15 分钟/macOS 30 分钟 Job 上限、仅上传小型 JSON。
不启用共享依赖缓存，避免污染隔离的 HOME；依赖安装用锁文件和固定版本，runner 使用最小权限，
第三方 Actions 固定提交，checkout 不持久化认证信息。测试不执行任何真实 SSH 登录或笔记读取。

若未来设置分支保护，请注意 GitHub 路径过滤会让文档 PR 的必需检查保持 Pending，
而手动 quick 也不等于完整 macOS 认证。本工作流不修改分支保护或自动合并；如需设为
必需检查，应先改为每个 PR 触发并提供稳定的汇总检查，或制定文档 PR 的独立门禁。

本地验证：

```bash
python3 -B tests/test_acceptance.py
python3 -I tests/acceptance.py --profile quick --setup --report pi-quick.json
python3 -I tests/acceptance.py --profile full --setup --report pi-full.json
```

已有锁定的 Node 开发依赖时，quick 可省略 `--setup` 离线运行（不要求任何额外 Python 包）。
退出码与原完整模式一致。请为每次运行使用新的报告文件名。

## 报告判读

| 总状态 | 退出码 | 判定 |
| --- | --- | --- |
| PASS | 0 | 所选 profile 的所有检查通过（quick 4 组，full 10 组） |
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
