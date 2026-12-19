# Remote Workspace 验证

在 `pi-remote-workspace` 目录中运行。以下开发依赖仅用于测试。

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
```

单元测试用本机进程模拟 SSH 传输，运行实际的文件工具和 Python 工作程序。覆盖路径边界、冲突写入、连接失败、命令取消、远端补全、配置兼容、会话隔离和命令范围。

## Pi 与 SSH 回环测试

在允许启动临时 sshd 的非 root Linux 环境运行。需要 OpenSSH 客户端、sshd、ssh-keygen、Python 3 和 pexpect。

```bash
python3 tests/loopback.py
python3 tests/loopback.py regular
```

脚本在临时 HOME 使用真实 Pi CLI、临时 SSH 密钥和仅监听 127.0.0.1 的 sshd 与模拟模型。不会调用真实模型或连接外部服务器。检查文件读写、Bash、路径补全和 A → B → A → B 的请求内容，验证同一项目恢复会话、不同项目不互串、重新进入后读取更新的规则，以及 `--new` 不携带旧对话。

支持 Unix 域套接字时可加 `--mux` 验证连接复用。明确禁用该能力的运行环境可加 `--fallback` 验证降级。
