# Pi Exit

在 Pi 交互终端输入 `/exit`，通过 Pi 的 `ctx.shutdown()` 请求正常退出。任务运行中可能要等 Pi 空闲。`/quit` 仍然可用。命令不接收参数，输入 `/exit extra` 只会显示用法。

## 安装

[用 curl 直接安装](../README.md#exit)，无需克隆仓库。

在仓库根目录执行以下命令。

```bash
sh install.sh pi-exit
```

入口位于 `~/.pi/agent/extensions/pi-exit/index.ts`。重启 Pi 或输入 `/reload` 即可生效。临时试用可执行 `pi --no-extensions -e ./pi-exit/index.ts`。

Remote Workspace 的启动器关闭全局扩展，0.2.1 起独立提供同一命令。使用 `piw` 时请更新 [Remote Workspace](../pi-remote-workspace/)。

## 验证

安装 Pi、Python 3 和 pexpect 后，从仓库根目录执行以下命令。

```bash
python3 pi-exit/tests/test_ui.py
```

测试使用临时 HOME，覆盖全屏与普通终端、默认路径发现、热加载、参数检查、正常退出事件、原生 `/quit` 及安装冲突保护。无需真实模型或账号。

[返回扩展列表](../README.md)
