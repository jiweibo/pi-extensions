# 验证记录与复测

## 0.2.1 退出命令回归

在 Pi 1.10.0 上通过 TypeScript 检查和 28 项自动化测试。本机回环 SSH 的 fullscreen 和 regular 测试均验证了带参数的 `/exit` 只提示用法，单独输入 `/exit` 返回状态码 0，未触发额外模型请求。重新进入后可取回刚才提交的后台任务及结果，再用 `/quit` 退出。复测命令见下方回环测试部分。

## 0.2.0 基线

2026-12-19 · Pi Remote Workspace 0.2.0

本次使用 Debian 13 x86_64、Node.js 24.24.0、Pi 1.10.0、OpenSSH 10.0p2 和 Python 3.12.16。官方示例来自 npm 的 @earendil-works/pi-coding-agent@1.10.0，examples/extensions/ssh.ts 的 SHA-256 是 c03bdef919457013e3798d10250f34255742fd3dc79885ac3d321b34f6a1149d。

## 结果

| 内容 | 结果 | 边界 |
|---|---|---|
| npm ci | PASS | 在独立目录根据锁文件安装 122 个开发包，关闭生命周期脚本 |
| npm run check | PASS | TypeScript 5.9.3 严格类型检查 |
| npm test | PASS，28/28 | 17 项原工作区测试和 11 项新增上下文测试。使用真实 Pi 会话、工具与 Python 工作逻辑。以本地进程替代 SSH 传输，使用合成文件、Conda 脚本和 GPU 输出 |
| 安装、覆盖升级、保留个人配置 | PASS | 临时 HOME，先安装 0.1.0，再安装 0.2.0。核对配置和既有会话占位文件哈希、安装文件和 piw --list。另测新版重复安装 |
| Pi 交互测试，fullscreen | PASS | 本机回环 OpenSSH，临时密钥与 SSH 别名，关闭复用 |
| Pi 交互测试，regular | PASS | 同上 |
| 工具调用、项目上下文、切换 | PASS | 本机 HTTP 模拟模型按顺序请求 write、edit、read、bash。验证实际结果、AGENTS.md 和 A → B → A 的上下文隔离 |
| 上下文、固定项和项目记忆 | PASS | 实际 Pi JSONL 压缩、重新打开、分支回退与取消固定。检索结果按工作区隔离。核对本机 HTTP 请求中未带入未选择的记录 |
| 日志、重复读取和 Git | PASS | 临时 Git 仓库两次提交。检查模拟模型收到的下一轮请求，重复内容只出现一次，版本变更后旧代码不再发送。检查原始会话文本和 /ctx raw 翻到末行 |
| /ctx compact | PASS | Pi 原生压缩流程、定制要求、提交 ID、保留指标、压缩后恢复和固定项。模型只返回可追踪的固定答复，未评估真实摘要质量 |
| 补全、! 命令、Conda | PASS | 真终端输入 @gd，命中远端 gdn.txt。用模拟激活脚本设置环境变量 |
| 后台任务与恢复 | PASS | SSH 提交 sleep 3 和 echo，退出 Pi，重新启动后核对同一 ID、done 0 和日志。另测重复提交、非零退出、跨项目查询和停止保护 |
| 连接复用选项 | PASS | ssh -G 检查实际参数，检查套接字目录权限与别名分离 |
| 真实复用主连接 | BLOCKED | 运行环境禁止 Unix 域套接字，创建 AF_UNIX 套接字返回 Operation not permitted。无法确认多次调用实际共用一条 TCP 连接 |
| 复用受限的降级路径 | PASS | 开启 multiplex 后，预检识别限制，禁用本次复用，通过回环 SSH 完成全流程。仅只读启动探测可重试，命令和文件写入不重放 |
| MacBook、外部服务器、真实 Conda 与 H20/6000D | 未测试 | 未访问个人凭证、生产仓库、外部 GPU 或真实模型服务；未测试跨公网中途断网或服务器重启 |

## 合成日志示例

本次在 `tests/context.test.mjs` 中构造 300 条编译进度，在中间插入普通文本和一条含 13.5 ms 的模拟警告。使用 Pi 1.10.0 的 `estimateTokens` 估计这一条工具返回，折叠前 2535，折叠后 173，减少约 93.2%。原文仍在会话中。对失败日志、短日志、诊断密集日志和非构建命令，测试要求跳过折叠。

这是可复现的合成样本，数值只代表该条返回的文本估计量。实际工作负载、总请求费用、缓存和端到端延迟都没有测量。13.5 ms 为测试占位值，与 GPU 实测无关。

## 重跑测试

开发依赖仅用于本机测试。请在非 root Linux 环境和解压后的源码目录执行。正常使用只需要 README 中的安装步骤。

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
```

测试脚本使用 Node 内置测试框架、Python 3、Bash 和本地 /usr/bin/ssh 的 -G 配置检查。运行 npm test 本身不会连接远端。新增测试使用真实 Pi SessionManager，覆盖追加式替换、原文保留、消息配对、错误保护、版本过期、重复读取、固定项与记忆隔离、统计和压缩回调。脚本覆盖项目选择和会话键、配置错误、SSH 参数、远端规则、中文及特殊字符路径、超长文件传输、变更冲突、路径越界、故障处理、超时、补全、GPU、后台任务和生命周期。

### 可选的回环端到端测试

仅在允许临时启动 sshd 的 Linux 开发环境执行。需要 sshd、ssh、ssh-keygen、Git、Python 3 和 pexpect。脚本只绑定 127.0.0.1，使用临时目录、临时密钥、本地合成模型和独立的 Pi 配置。测试结束会停止临时服务并清理目录。无需真实 GPU、用户模型凭证或外部服务器。临时 HOME 将 keepRecentTokens 调低至 10，方便短测试触发真实 Pi 压缩流程。不会更改用户配置。

```bash
python3 -m venv .venv
.venv/bin/python -m pip install pexpect
.venv/bin/python tests/loopback.py
.venv/bin/python tests/loopback.py regular
```

允许 Unix 域套接字时可运行以下命令，要求 --doctor 确认真实 master 处于 active 状态。

```bash
.venv/bin/python tests/loopback.py --mux
```

明确禁止 Unix 域套接字的环境可用以下命令专测自动降级。该用例预期 master 为 disabled，因此不要在正常支持复用的机器上将它当作通用验收项。

```bash
.venv/bin/python tests/loopback.py --fallback
```

## MacBook 和 GPU 服务器验收清单

1. 查看 piw --list，分别运行 piw --doctor --project mma 和 piw --doctor --project vllm，核对 SSH 主机、目录、会话位置和主连接状态。
2. 若开启复用，确认 OpenSSH master 为 active。需要进一步核实复用时，在本机另一个终端执行下面的检查，使用同一 SSH 别名和对应的控制套接字。只对预期工作区检查，不用结束主进程。
3. 运行 piw --project mma，输入 !hostname、!pwd、!git status --short；输入 @kernels/，核对候选属于远端项目。
4. 用 /ws vllm 切换项目。验证 !which python、!echo "$CONDA_DEFAULT_ENV"。再切回 mma，确认历史保持独立。
5. 在指定项目中将 /gpu 的读数与 !nvidia-smi 对比；使用 /gpu off 关闭轮询。
6. 用 /job submit echo start && sleep 45 && echo finished 启动轻量任务，记录 ID 后退出，重新启动并查看 /jobs 和 /job log ID。确认 done 0 和 finished。
7. 按需检查 /job stop。先新建只运行 sleep 的临时测试任务，核对项目和 ID 后再确认停止。
8. 在一个测试项目执行 /pin 与 /memory experiment，发送普通任务后用 /pins 和 /memory search 检查。切换工作区确认隔离，再回原项目用 --new 验证项目记录存在、分支固定项为空。
9. 恢复原会话，在已有较长历史时执行 /ctx compact。核对摘要中的基线、单位、提交与待验证项，再用 /ctx logs 和 /ctx raw ID 查看已折叠的日志。
10. 在测试仓库切到另一已有提交，发送只读任务，请模型重读相关文件。核对 Git 变化提示和新代码内容。未提交变更请另外检查。

默认套接字目录在 ~/.pi/rw/cm。以下命令输出文件名，不会打开或关闭连接。将 SOCKET 替换为相应的实际套接字完整路径。

```bash
ls -l ~/.pi/rw/cm
ssh -S SOCKET -O check h20
```
