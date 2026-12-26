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

[Pi regression](../.github/workflows/acceptance.yml) 对目标为 main 的 PR 不做路径过滤。
这套验收只需将 **Pi acceptance gate** 设为必需检查。它使用 `always()` 直接依赖分类、
Linux 和 macOS 三个 Job，无需 checkout、安装依赖或读取令牌。

| 触发场景 | Linux quick | macOS ARM64 full | 汇总结论 |
| --- | --- | --- | --- |
| 代码、混合变更、空差异 | 必须成功 | 必须成功，与 Linux 并行 | 两端成功才通过 |
| 纯文档 PR | 跳过 | 跳过 | 分类成功且两端均为 skipped 才通过 |
| 分类出错、结果缺失或计划外跳过 | 视执行进度而定 | 视执行进度而定 | 拒绝 |
| 手动 quick | 必须成功 | 跳过 | 仅产生 Pi workflow_dispatch quick summary |
| 手动 full、main 非文档 push | 必须成功 | 必须成功 | 各自独立汇总，不提供 PR 必需检查 |

分类只在 PR 和合并队列（`merge_group`）拉取完整历史。按事件给出的 base 和 head 做三点比较，
使用 NUL 分隔的文件名，禁用重命名识别，以便同时检查旧路径和新路径。所有变更路径必须
以小写 `.md` 结尾或等于根目录的 `LICENSE`，且至少有一个变更，才算纯文档。
删除代码、把代码改名为文档、修改工作流或锁文件都走双平台。差异计算失败会阻断合并。
文档 PR 只运行分类和汇总两个短 Ubuntu Job。main push 保留原文档过滤。

| Job | 内容 | 成功条件 |
| --- | --- | --- |
| Linux quick（Ubuntu 24.04） | Remote Workspace、Obsidian、Recall 各一组类型检查和单测，另跑验收器和门禁自测 | JSON 6 PASS、0 FAIL、0 SKIP，全部自测通过 |
| macOS ARM64 full（macos-26） | 同样六组类型检查和单测，另跑普通 PTY、全屏 PTY 各三组及真实 tmux 两组 | JSON 14 PASS、0 FAIL、0 SKIP |

快速模式不创建 Python venv、不安装 pexpect/AsyncSSH、不检查 tmux 或执行交互场景；
八组交互场景不计入 quick 的 SKIP。两个模式都复用同一次运行的锁定依赖，Recall 的
`types/recall` 检查 `index.ts`，`unit/recall` 运行 [view.test.mjs](../pi-recall/tests/view.test.mjs)。
Recall 至少要执行 PR #15 已有的 11 项单测且全部通过，避免 Node 把空文件算作一项通过。JSON 包含
`environment.profile` 和 `environment.expected_cases`；缺失/重复/意外的检查组均判 FAIL。
任一 FAIL 或 SKIP 均返回非零，CI 不使用 continue-on-error，不会把环境不足当作成功。
完整验收要求两端都成功。即使 Linux 失败，已启动的 macOS 也会继续执行并独立报告结果，可能增加失败运行的用量。

每次验收正常结束（含测试失败、依赖缺失和 SKIP）均生成独立 JSON。
Actions 以 run ID 和 attempt 区分 artifact，保留 14 天；在失败后亦尝试上传，
缺失 JSON 会使上传步骤失败。runner 崩溃、取消、尚未开始或超时强制终止时可能没有报告，
应查看 Job 的结论和终端诊断，不可视为通过。报告中的 commit 是实际 checkout 的 SHA
（PR 默认是 GitHub 测试合并提交），并记录系统、架构与依赖版本。

同一事件、ref 和手动 profile 的新运行会取消旧运行。手动 quick 与 full 互不取消。
分类通过后，full 同时申请 Linux 和 macOS runner，各自的排队时间取决于平台容量。
macOS 按需安装 tmux。Linux 和 macOS 的验收时限分别为 15 分钟和 30 分钟。
不启用共享依赖缓存，避免污染隔离的 HOME；依赖安装用锁文件和固定版本，runner 使用最小权限，
第三方 Actions 固定提交，checkout 不持久化认证信息。测试不执行任何真实 SSH 登录或笔记读取。

### 分支保护建议

1. 先在代码 PR 和纯文档 PR 上核对 Checks，确认两者都有同名的 `Pi acceptance gate`。
   代码 PR 的两个 JSON 应对应同一测试合并 SHA。用手动 quick 验证其名称独立。
2. 在 GitHub 的 Settings → Rules → Rulesets（或 Branches 中的经典分支保护）选择 main，
   要求通过 PR 合并，启用 Require status checks to pass。为这套验收仅选
   `Pi acceptance gate`，来源选 GitHub Actions，保留仓库其他无关必需检查。
   若列表为空，先确认近七天有该检查成功记录。建议要求分支与 main 保持最新。
3. 避免其他工作流复用该名称。对工作流和验收脚本的变更设置必要的代码审阅。
   合并队列已接入同名检查，启用队列前另做实跑验证。本工作流不配置保护规则或自动合并。

验收器的 SKIP 会以退出码 2 使平台 Job 失败。分类或平台 Job 返回 failure、cancelled，
以及代码路径中任一 skipped 均无法通过。整次运行被取消时，若汇总仍能执行则显式失败；
若 GitHub 已终止调度，应在最新提交上重跑 PR 工作流，确认必需检查明确成功。
提交消息跳过 CI、合并冲突或外部贡献者运行待批准仍可能阻止检查产生。

参考 [GitHub 必需检查故障排查](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks)
和 [受保护分支](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)。

### 本地验证

门禁测试从 YAML 中提取并执行分类和汇总脚本，请先审阅工作流。使用普通用户、Git、Bash
及装有 PyYAML 6.0.3 的 Python 环境。仅门禁自测使用 PyYAML。依赖准备好后前两条测试可离线运行。
测试使用临时 Git 仓库和合成结果，不模拟 GitHub 调度服务。

```bash
python3 -B tests/test_acceptance.py
python3 -I tests/test_ci_gate.py
python3 -I tests/acceptance.py --profile quick --setup --report pi-quick.json
python3 -I tests/acceptance.py --profile full --setup --report pi-full.json
```

已有锁定的 Node 开发依赖时，quick 可省略 `--setup` 离线运行（不要求任何额外 Python 包）。
退出码与原完整模式一致。请为每次运行使用新的报告文件名。

## 交互测试调度

full 完成类型检查和单测后，先提交耗时较长的三种 Remote Workspace 场景，再提交 Obsidian 和 Recall。
最多同时运行三个场景，每个场景使用独立的临时目录，报告按终端类型排列。
Recall 复用 [test_ui.py](../pi-recall/tests/test_ui.py)，仅依赖 Pi 和 pexpect。即使缺少 SSH、AsyncSSH 或 tmux，
两个 Recall 交互场景仍可运行，受影响的其他场景按原规则记为 SKIP。
输入和匹配后的重绘等待在连续 80 毫秒无新输出时提前结束，持续输出时保留原等待上限。
测试仍按具体提示、文件和进程状态判定结果。SSH 恢复超时、Esc 清理时限和取消后检查写入的观察窗口不变。

## 报告判读

| 总状态 | 退出码 | 判定 |
| --- | --- | --- |
| PASS | 0 | 所选 profile 的所有检查通过，检查组清单见报告中的 `environment.expected_cases` |
| FAIL | 1 | 断言、执行、超时或准备失败。先查 JSON 里首个失败的阶段，再看终端诊断 |
| SKIP | 2 | 没有失败，但依赖或环境限制使部分场景无法运行。缺 tmux 或禁止 Unix socket 时，仍跑两种 PTY |

退出码表适用于生成了报告的运行。参数错误也可能返回 2。每条 `results` 记录对应一组检查。单测的用例计数与 `stages` 子步骤不重复计入汇总。同组前序步骤失败后，尚未执行的步骤为 SKIP。检查 `environment.system` 是否为 Darwin，确认报告出自 macOS。

| 场景 | 关键证据 |
| --- | --- |
| pty/recall、fullscreen/recall | 对应 regular、fullscreen。检查排版切换、翻页和缩放（navigation），提问筛选、回答配对、无完整回答和逐级返回（questions），工具日志过滤及正常退出（tools-exit） |
| Remote Workspace 和 Obsidian | 普通深色 PTY、全屏浅色 PTY、独立 tmux 全屏窗格。tmux 使用私有 socket 和空配置，检查窗格可见文本以及 Pi 原始样式 |
| workspace / sessions | 本地 → A → B → A → 本地。检查规则、记忆、补全、工具落盘、模型历史与工作目录。重启 `pi -c`，执行 `/ws --new`、`/ws a --new` 和 `/ws a --resume`，选择 A 后再次确认远端目录 |
| host-key / idle-recovery | 移走临时 known_hosts 后命令不得落到本地。将 B 改到无监听的回环端口，等待底栏显示网络异常。还原端口，等待底栏自动恢复后才输入命令确认仍在 B。两轮探测约需 30 秒 |
| reload / esc-manual / esc-model / exit | 绑定改变时拒绝执行，修复并重载。两种 Bash 入口各按一次 Esc，5 秒内验证 TERM 标记和进程组内两个 PID 的状态。忽略 TERM 的子进程也必须停止，再发命令仍可用 |
| local-log / remote-log | 模拟本地 CLI 返回有效 Vault，但 eval 失败。取消时不写文件。确认后仅在本地测试库生成 Pi/demo/Chat.md，校验工作区和本轮问答，排除本地旧对话、规则、记忆和 Bash 输出 |
| summary-privacy-exit | 显式目标跳过 eval，检查笔记名与目录不进入总结请求。取消、截断均不保存。Pi 应正常退出 |

## 隔离边界

- 每个交互场景都有独立 HOME、合成会话和临时工作区。子进程只接收指定的环境变量，不继承 SSH agent、API Key、个人 Pi 路径或已有 tmux 连接。
- Recall 使用锁定版本的 Pi、临时 agent 目录和显式指定的合成 JSONL。以离线模式仅加载 Recall，不启动 SSH 或 HTTP 服务，不调用模型。Remote Workspace 和 Obsidian 使用本机回环模拟服务。
- OpenSSH 通过 `-F` 使用临时配置，仅连接 127.0.0.1 上的 AsyncSSH 服务。密钥每次生成，服务端不加载登录配置。测试执行真实 worker 和 Bash，断线通过切换到保留端口触发。原有 Linux sshd 入口保留。
- 模拟 Obsidian CLI 由 `OBSIDIAN_CLI` 显式指定，防止走到真实应用。测试覆盖扩展行为，无法验证桌面应用注册、真实笔记库或个人 SSH 跳板机。普通终端使用伪终端，未操控 Terminal.app 或 iTerm2 窗口。
