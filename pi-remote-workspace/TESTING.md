# Remote Workspace 测试

MacBook 请使用[跨平台集成验收](../tests/README.md)，可以同时验证普通终端、全屏、tmux 和本地日志归档。

## 本地检查

在 `pi-remote-workspace` 目录中运行。需要 Node.js 22.19+ 或 24+、npm、Python 3 和 Bash。npm 依赖只用于开发和测试。

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
```

单元测试用临时可执行文件代替 SSH 客户端，运行实际 Pi 工具和 Python 处理程序。覆盖配置、文件边界、冲突写入、超时、取消、远端补全、会话绑定、切换期间的工具保护和重复安装。另检查 `--new` 参数和补全、主机或目录变更、规则文件优先级、记忆文件的 UTF-8 字节上限、无效编码和越界符号链接。不会读取个人 SSH 配置或访问远端。

### 本地 Skill 与离线恢复

使用临时 HOME、受控 PATH、合成 Skill、模拟 CLI 和模拟 SSH，覆盖纯工作区配置、热发现、同一会话混合操作、陌生程序调用、精确参数授权、按目标及程序隔离、撤销、脚本逐次确认、参数拒绝和认证错误脱敏。首次发现不启动 CLI。

```bash
node --test --test-name-pattern='flat workspaces|mixed operations|exact grants|literal argv|project programs|hot discovery|CLI auth|cancelled SSH password|offline picker|invalid project policy' tests/workspace.test.mjs
```

完整验收在普通终端、全屏和 tmux 使用实际 Pi 和临时回环 SSH。移走测试主机密钥记录后重载，会话只向模拟模型提供两个本地工具。模型读取合成 Skill，通过真实 Pi 弹窗允许本次调用，验证临时 fixture-query 程序返回的合成查询结果。恢复密钥记录后运行 `/ws reconnect`，检查会话消息、规则和六个工具。该步骤记为 `hybrid`。

### 工作区配置报错

`npm test` 用临时配置验证文件名误写、文件缺失、目录误用、空文件、JSON 语法、工作区名、未知字段和多个字段同时出错。检查行列从 1 开始，提示包含实际配置路径，不回显字段值、解析器原文或终端控制字符。

配置错误时，启动本地终端和执行 `/ws` 都应收到错误通知，命令补全不重复弹错。确认没有新的 SSH 请求，也没有切换会话。远程恢复失败后，工具仍被禁用，`/ws local` 可用。

重复工作区名、重复 `host` 和 Unicode 转义后同名的 `host` 都使用原始 JSON 文本构造。最后一个目标与已保存的会话一致，确保即使通过会话身份检查也能发现静默覆盖。模拟 SSH 计数应在配置有误时保持不变，修正后执行 `/ws A --new` 才会增加。

### 会话中的 SSH 状态

`npm test` 使用模拟 SSH 和可控时钟验证底栏。命令、读写、编辑、补全都应报告 SSH 错误。返回 255 且没有明确 SSH 错误时，只额外检查连接，不重放原操作。远端程序主动返回 255、文件不存在、命令超时和 Esc 均不得误报。

检查计时、8 秒超时、恢复、旧会话清理和并发结果顺序。密码认证失败后自动检查应暂停。切换到不同目标失败时保留当前状态，对当前目标的检查失败时显示错误。

### 远端命令中断

`npm test` 会通过模拟 SSH 启动实际的 Python worker 和 Bash 进程。测试使用临时目录、短时子进程和 `ps`，不需要 GPU。

| 场景 | 通过条件 |
| --- | --- |
| 正在执行时取消 | 组长捕获 TERM 并退出，忽略 TERM 的子进程也停止。同一工作区内的另一条命令正常返回，取消未额外调用 SSH |
| 命令超时 | 即使 Bash 已退出，继承输出管道的同组后台进程也会被停止 |
| 输出关闭或堵塞 | 静默进程可以取消。暂停读取大量输出时，worker 仍能收到输入通道关闭事件 |
| 启动前取消 | 已取消的请求不创建 SSH 进程。延迟启动的 worker 看到输入已关闭时跳过命令 |
| SSH 无响应 | 超过清理等待时间后终止本地客户端，报告未确认状态并删除临时密码助手 |
| 正常执行 | 命令标准输入为 EOF，多行脚本、合并输出、大块二进制数据、非零退出码和信号退出码保持正确 |

### SSH 认证异常离线回归

`tests/workspace.test.mjs` 中的 SSH 客户端是临时 Bash 脚本，不是系统的 `ssh`。它模拟密码认证、主机密钥失败、网络失败、挂起、超时和取消，并把调用参数写入测试临时目录。测试会确认单次预检只启动一个 SSH 进程、密码不在 argv 中、`NumberOfPasswordPrompts=1` 生效，且将故障区分为 `auth-password`、`auth-key`、`host-key`、`network`、`protocol`、`timeout` 和 `cancelled`。成功、失败、超时和取消后都必须删除 `SSH_ASKPASS` 临时目录。下面的命令可以在 macOS 上使用隔离的 `HOME`、`TMPDIR` 和空的 SSH agent 环境执行：

```bash
cd /path/to/pi-extensions/pi-remote-workspace
isolated_home=$(mktemp -d)
isolated_tmp=$(mktemp -d)
trap 'rm -rf "$isolated_home" "$isolated_tmp"' EXIT
export HOME="$isolated_home"
export TMPDIR="$isolated_tmp/"
unset SSH_AUTH_SOCK
npm run check
npm test
```

如果尚未安装 npm 依赖，先执行 `npm ci --ignore-scripts --no-audit --no-fund`；它只从 npm registry 安装测试依赖，不启动 SSH 连接。验收过程中不会读取或修改 `~/.ssh/config`，也不会访问远端服务器。

连接复用由用户已有的 OpenSSH 配置负责，扩展不会创建持久 ControlMaster socket。可以用临时配置验证 OpenSSH 的复用参数解析，而不触碰个人配置或发起连接：

```bash
ssh_home=$(mktemp -d)
cat > "$ssh_home/config" <<EOF
Host mock
  HostName 127.0.0.1
  ControlMaster auto
  ControlPersist 30
  ControlPath $ssh_home/control-%C
  ForwardAgent no
EOF
ssh -F "$ssh_home/config" -G mock | grep -E '^(controlmaster|controlpersist|controlpath|forwardagent) '
rm -rf "$ssh_home"
```

预期输出包含 `controlmaster auto`、`controlpersist 30`、临时 `controlpath` 和 `forwardagent no`。该检查只解析配置；不会建立 socket。实际连接验收仍需用户在确认主机密钥后手动运行 `ssh -o BatchMode=yes ALIAS true`，本测试套件不会代替这一步。

## 真实 Pi 与 OpenSSH 回环测试

在允许启动临时 sshd 的非 root Linux 环境中运行。需要 OpenSSH 客户端、sshd、ssh-keygen、Python 3 和 pexpect。先安装上面的开发依赖。

```bash
python3 tests/loopback.py regular
python3 tests/loopback.py fullscreen
```

脚本在临时 HOME 运行仓库的统一安装脚本，通过 Pi 自带的扩展发现机制加载四个扩展。SSH 使用临时配置和密钥。sshd 与模拟模型仅监听 127.0.0.1，不连接外部服务器，不使用个人模型凭证。

| 场景 | 通过条件 |
| --- | --- |
| 配置错误与修复 | 启动时显示 `a.root` 路径错误。再次执行 `/ws a` 显示尾逗号所在的 JSON 行。修正文件后，无需重启即可进入 A。恢复会话时移除配置，底栏应显示配置错误 |
| 本地 → A → B → A → 本地 | 模型请求只包含目标项目的历史和规则，返回后恢复之前的消息 |
| 工作区状态栏 | 普通模式使用深色主题，全屏模式使用浅色主题。检查工作区名称的加粗和颜色、主机和项目根目录。窗口从 140 列缩到 24 列时保留示例工作区和主机，放宽后恢复完整路径 |
| 文件操作 | 补全能看到 A 的文件。四个工具写入、编辑、读取并用 Bash 复核内容，本地和 B 都没有产生同名文件 |
| Esc 中断 | 在 B 运行手动 `!` 命令和模拟模型调用的 `bash`。分别等到子进程就绪后发送一次 Esc，检查组长收到 TERM、两者均已停止，再执行命令确认工作区仍为 B |
| 恢复会话 | `/exit` 后从原目录运行 `pi -c`，恢复 B 的对话和 SSH 目标，加载已更新的项目记忆 |
| 新建会话 | `/ws --new` 仍在 B，`/ws a --new` 进入新的 A。检查 SSH 目标、模型实际收到的消息和本地会话文件，确认旧对话保留且没有混入新会话 |
| 工作区恢复选择器 | `/ws a --resume` 只显示 A 的会话。选择后直接恢复，检查 SSH 目标和远端工具重新绑定，并确认 B 或本地会话没有出现在列表中 |
| 规则与记忆 | A 同时有两种大小写的规则文件，B 只有小写文件。检查项目记忆随切换刷新、详细记录没有自动载入，删除 `MEMORY.md` 后 `/reload` 不再注入旧内容 |
| SSH 主机校验失败 | `!` 不会在本机执行，底栏显示主机密钥验证失败。尝试切换或新建远程会话失败后仍停留在 B |
| 空闲断线与恢复 | 将临时配置中的 B 指向没有监听的回环端口，不输入命令。底栏应显示网络异常，恢复配置后自动显示原工作区。此步骤通常需要约 30 秒 |
| 目标被修改或配置缺失 | 阻止工具和 `!`，修复后 `/reload` 恢复。删除配置后仍可使用 `/ws local` |
| 进程退出 | 脚本输出 `PASS` 并以状态码 0 退出 |

回环脚本会检查进程组号和 `ps -p PID -o stat=` 返回的进程状态。若子进程已退出、等待系统回收，测试将其视为停止。真实 GPU 验收需在测试机器上记录前台任务的 PID 和显存占用，按 Esc 后用 `!nvidia-smi` 核对该 PID 消失，并确认其他任务仍在运行。

## 其他扩展回归

在仓库根目录执行。确保终端能找到 `pi`。

```bash
python3 pi-exit/tests/test_ui.py
python3 pi-recall/tests/test_ui.py regular
python3 pi-recall/tests/test_ui.py fullscreen
```

回环环境无法覆盖个人 SSH 跳板机、网络延迟和其他第三方扩展。实际使用时可先通过 `!hostname`、`!pwd` 核对目标，再进行写入。
