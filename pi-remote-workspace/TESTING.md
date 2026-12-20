# Remote Workspace 测试

## 本地检查

在 `pi-remote-workspace` 目录中运行。需要 Node.js 22.19+ 或 24+、npm、Python 3 和 Bash。npm 依赖只用于开发和测试。

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
```

单元测试用临时可执行文件代替 SSH 客户端，运行实际 Pi 工具和 Python 处理程序。覆盖配置、文件边界、冲突写入、超时、取消、远端补全、会话绑定、切换期间的工具保护和重复安装。另检查 `--new` 参数和补全、主机或目录变更、规则文件优先级、记忆文件的 UTF-8 字节上限、无效编码和越界符号链接。不会读取个人 SSH 配置或访问远端。

## 真实 Pi 与 OpenSSH 回环测试

在允许启动临时 sshd 的非 root Linux 环境中运行。需要 OpenSSH 客户端、sshd、ssh-keygen、Python 3 和 pexpect。先安装上面的开发依赖。

```bash
python3 tests/loopback.py regular
python3 tests/loopback.py fullscreen
```

脚本在临时 HOME 运行仓库的统一安装脚本，通过 Pi 自带的扩展发现机制加载三个扩展。SSH 使用临时配置和密钥。sshd 与模拟模型仅监听 127.0.0.1，不连接外部服务器，不使用个人模型凭证。

| 场景 | 通过条件 |
| --- | --- |
| 本地 → A → B → A → 本地 | 模型请求只包含目标项目的历史和规则，返回后恢复之前的消息 |
| 文件操作 | 补全能看到 A 的文件。四个工具写入、编辑、读取并用 Bash 复核内容，本地和 B 都没有产生同名文件 |
| 恢复会话 | `/exit` 后从原目录运行 `pi -c`，恢复 B 的对话和 SSH 目标，加载已更新的项目记忆 |
| 新建会话 | `/ws --new` 仍在 B，`/ws a --new` 进入新的 A。检查 SSH 目标、模型实际收到的消息和本地会话文件，确认旧对话保留且没有混入新会话 |
| 原生恢复 | `/ws a --resume` 准备 A 上下文，随后执行 Pi 原生 `/resume`。选择带工作区标记的会话后，检查 SSH 目标和远端工具重新绑定 |
| 规则与记忆 | A 同时有两种大小写的规则文件，B 只有小写文件。检查项目记忆随切换刷新、详细记录没有自动载入，删除 `MEMORY.md` 后 `/reload` 不再注入旧内容 |
| SSH 主机校验失败 | `!` 不会在本机执行。尝试切换或新建远程会话失败后仍停留在 B |
| 目标被修改或配置缺失 | 阻止工具和 `!`，修复后 `/reload` 恢复。删除配置后仍可使用 `/ws local` |
| 进程退出 | 脚本输出 `PASS` 并以状态码 0 退出 |

## 其他扩展回归

在仓库根目录执行。确保终端能找到 `pi`。

```bash
python3 pi-exit/tests/test_ui.py
python3 pi-recall/tests/test_ui.py regular
python3 pi-recall/tests/test_ui.py fullscreen
```

回环环境无法覆盖个人 SSH 跳板机、网络延迟和其他第三方扩展。实际使用时可先通过 `!hostname`、`!pwd` 核对目标，再进行写入。
