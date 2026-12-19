# Pi Remote Workspace 0.2.1

在 Mac 或 Linux 终端里运行 Pi，直接读写远端仓库、执行 Bash、查看 GPU、提交耗时任务。适合在同一台笔记本上切换 MMA、vLLM 和多台 GPU 机器。远端只需已有的 SSH、Python 3 和 Bash，无需安装 Pi、常驻服务或同步仓库。

基于 [Pi 官方 ssh.ts](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/extensions/ssh.ts) 的工具替换方式开发。验证版本为 Pi 1.10.0。源码、配置样例和回归测试均在本包中。0.2.0 加入上下文统计、固定项、编译日志回看、重复读取清理、Git 版本感知、工程摘要和项目记忆。继续沿用原工作区和会话目录，未接入 RunRelay。

0.2.1 内置 `/exit`。它请求 Pi 正常退出，保留 `/quit`。通过 `/job submit` 提交的任务可在重新进入后用 `/jobs` 查看。远程模式不会自动加载全局扩展，使用本命令无需另外安装 Pi Exit。

[用 curl 下载并安装完整工作区](../README.md#remote-workspace)，无需克隆仓库。请勿单独加载本目录的 `index.ts`。

**从旧版升级**  退出正在运行的 piw，从本仓库根目录重新安装。已存在的工作区配置和会话保持原位。首次安装请先看第 1 节。上下文命令和使用示例见第 4 节。

```bash
cd pi-remote-workspace
sh install.sh
export PATH="$HOME/.local/bin:$PATH"
piw --list
piw --doctor
piw
```

`piw --doctor` 会连接当前目标。首次运行前请检查工作区配置。

## 1. 快速开始

### 1.1 检查环境

| 所在机器 | 准备项 |
|---|---|
| 本地 | macOS 或 Linux，Node.js 22.19+ LTS 或 24+，OpenSSH 客户端，PATH 内可找到 Pi |
| 远程 | Linux，SSH 已可用，非交互 shell 能找到 bash、python3（建议 3.9+）。后台任务需要 /proc 和可写的用户目录 |
| 选用 | 版本感知需要 git，GPU 查询需要 nvidia-smi，自动激活环境需要指定 conda.sh 与环境名 |

先在本地检查已有的开发环境。以下以 SSH 别名 h20、远程仓库 /workspace/mma 为例，请换成你的实际值。

```bash
node --version
pi --version
ssh -V
ssh h20 'command -v python3 && command -v bash && cd /workspace/mma && pwd'
```

若还没装 Pi，可用下面的命令安装本次验证过的版本。已安装其他版本时先确认是否要调整版本。模型认证在本地 Pi 中完成。

```bash
npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.10.0
pi
```

首次 SSH 连接请按你所在环境的方式核对服务器主机密钥指纹。扩展采用严格主机密钥校验和批处理认证，需提前完成 known_hosts 登记，并能通过密钥或本地 SSH agent 登录。配置示例放在本机 ~/.ssh/config 中。已经有别名时直接复用即可。

```sshconfig
Host h20
    HostName h20.example.org
    User developer
    IdentityFile ~/.ssh/id_ed25519
    IdentitiesOnly yes

Host gpu6000d
    HostName gpu6000d.example.org
    User developer
    IdentityFile ~/.ssh/id_ed25519
    IdentitiesOnly yes
```

### 1.2 安装

下面的命令从本仓库根目录执行。安装脚本只写当前用户目录，不改 shell 配置、原 Pi、认证文件和 SSH 配置，不连接远程机器。运行扩展无需 npm install。

```bash
cd pi-remote-workspace
sh install.sh
export PATH="$HOME/.local/bin:$PATH"
```

希望每次终端都能找到 piw 时，把上面的 export 行加到 ~/.zshrc 或对应 shell 配置。文件布局如下。

| 本机路径 | 用途 |
|---|---|
| ~/.local/bin/piw | 指向启动器的符号链接 |
| ~/.local/share/pi-remote-workspace/ | 七个运行文件、包信息和许可 |
| ~/.config/pi-remote/workspaces.json | 个人配置，重新安装会保留 |
| ~/.pi/rw/ | 按工作区保存会话、项目记忆和空工作目录，另有连接复用目录 |

### 1.3 先配一个项目

编辑 ~/.config/pi-remote/workspaces.json。把示例内容替换成下面的配置，换掉 host、root 即可。只在可信项目使用默认开启的远程 AGENTS.md。

```json
{
  "defaultProject": "mma",
  "multiplex": true,
  "projects": {
    "mma": {
      "host": "h20",
      "root": "/workspace/mma",
      "agents": true,
      "gpuSeconds": 10
    }
  }
}
```

```bash
piw --list
piw --doctor
piw
```

看到 Remote Workspace 和正确的 SSH 主机、目录后，在 Pi 内逐行执行下列命令。若没有看到工作区标志或出现扩展加载错误，请退出检查安装，别在不确定的终端里运行命令。

```text
!hostname
!pwd
!git status --short
/gpu
```

其中 !pwd 应该显示远端仓库路径。Pi 自带页脚里的本地 cwd 属于会话存储目录。可以用 piw --tui-mode regular 或 piw --tui-mode fullscreen 选择界面，不需要先进入服务器上的 tmux。

## 2. 多台服务器与项目切换

参考 workspaces.example.json。每个项目名对应一个远程工作区。同一个仓库部署在两台机器上时，用两个名字，例如 mma 和 mma-6000d。

| 配置项 | 用法 |
|---|---|
| defaultProject | 直接输入 piw 时选中的项目名 |
| projects.<名字>.host | SSH 别名或 user@host。端口、跳板机和密钥放在 SSH 配置中 |
| root | 远程仓库的绝对路径，必须存在，不可指定 / |
| agents | 默认 true。加载项目根目录的 AGENTS.md，UTF-8，最大 64 KiB。false 跳过 |
| conda | 可选，例 {"script":"~/miniconda3/etc/profile.d/conda.sh","env":"vllm"}。env 可用环境名或绝对路径 |
| gpuSeconds | 缺省或 0 关闭状态栏轮询，开启时填 3 到 3600 的整数秒 |
| multiplex | 默认 true。OpenSSH ControlMaster=auto，空闲后保留 120 秒。设为 false 可显式禁用 |
| sshConfig | 可选，本机 SSH 配置文件绝对路径，对应 ssh -F |

配置文件请勿写密码、API Key 或私钥。使用 PIW_CONFIG 和 PIW_STATE 环境变量可替换默认配置位置和本机状态目录。配置变更后重新启动 piw。

| 终端指令 | 作用 |
|---|---|
| piw | 打开默认工作区，默认继续最近一次会话 |
| piw --project vllm | 切到 vllm |
| piw --host gpu6000d | 按主机快速选择。若有多个项目匹配，提示指定 --project |
| piw --project mma --new | 新会话 |
| piw --project mma -r | 从该项目历史中选择 |
| piw --doctor --project vllm | 检查目录、AGENTS.md、Conda、复用主连接、GPU 和近期任务 |
| piw --local | 在当前目录启动原版 Pi，可继续传入原生参数 |
| piw --help | 查看可用启动参数，包括 --model、--provider、--thinking、--offline |

Pi 内输入 /ws 打开选择器，或用 /ws mma-6000d 直接切换。切换要求本轮已经完成。启动器退出旧 Pi 再打开目标项目，目标不可达时会报告错误并退出。先提交需要保留的后台任务，编辑器里未发送的草稿不随切换迁移。

本地会话键由项目名、SSH 别名和规范化远程路径共同计算。更换其中任一项都会得到新的会话目录。改写同名 SSH 别名背后的物理机器时，请改用新别名。相同工作区同时开多个窗口时，第二个窗口建议加 --new。不要用默认 Pi 的恢复命令打开工作区的会话文件，请从 piw 恢复。

**可选的默认入口**。想输入 pi 就进入默认远程工作区，可在 ~/.zshrc 里用以下函数替换之前自定义的 pi 函数或别名。安装脚本不会自动添加它。保留原始 pi 命令时直接使用 piw 即可。

```bash
pi() {
    command piw "$@"
}
```

启用后用 pi --local 运行原版 Pi，pi --project mma 切项目。运行 pi --local --version 可检查本地 CLI 版本。

## 3. 远程操作

### 文件、规则和补全

- Pi 的 read、write、edit 和 bash 委托给远端。! 命令也走同一路径。远端改动直接落盘，Git 操作影响服务器的工作树。
- 在普通消息中输入 @ 或 @kernels/so，等待候选后用 Tab 选择。按所在目录和文件名前缀补全，最多 100 项。含空格的路径自动加引号。不扫描整个仓库，不支持 ..、绝对路径、含双引号或控制符的候选。补全插入路径，模型按需调用 read。
- 文件工具支持项目相对路径或项目内绝对路径。远端检查解析后的路径，拒绝指向项目外的符号链接。普通文件上限 16 MiB。写入用同目录临时文件替换，edit 写回前校验原内容摘要。新文件默认权限 0600，已有文件保留常规权限位。替换不保留原 inode、ACL、扩展属性或硬链接关系，禁止多客户端同时改同一文件。
- 项目根目录的 AGENTS.md 在会话开始时读取，后续加入模型的系统上下文。修改后重启 piw 或重新进入工作区。不会递归自动扫描子目录规则，也不会加载远端 .pi 下的可执行扩展。若内容不可信，先设置 agents 为 false。
- 每条 bash、! 和后台任务各自启动新 Shell。配置 conda 后每次自动 source 并激活，激活失败时用户命令不会继续。文件读写、补全及 GPU 查询直接使用服务器系统环境。跨命令不保留 cd、export 等临时状态。

在 Pi 中检查 Conda 时使用下面的命令。

```text
!echo "$CONDA_DEFAULT_ENV"
!which python
!python -c "import sys; print(sys.executable)"
```

### GPU

| Pi 内指令 | 效果 |
|---|---|
| /gpu | 立即查看所有卡的编号、利用率、显存用量与温度 |
| /gpu on | 开始轮询。配置为 0 时临时使用 10 秒 |
| /gpu off | 停止当前会话轮询 |

状态栏显示第一张卡和额外卡数。查询失败时标为 unavailable，至少等待 30 秒再试，不阻塞文件工具。重新进入项目恢复配置值。

### 后台任务和断线恢复

先用无副作用示例验收。ID 由本地生成，提交回执和 /jobs 会显示实际值。命令里的 ID 需自行替换。

```text
/job submit echo start && sleep 45 && echo finished
/jobs
/job status ID
/job log ID
/job stop ID
```

最后一条是可选的停止测试，会先请求确认。断线验收请跳过停止命令，退出 Pi，稍后重新运行同一个项目的 piw，再执行 /jobs 和 /job log ID。预期看到 done 0 和 finished。注意不要把密钥放入命令或日志。

| 状态 | 含义 |
|---|---|
| running | 进程组、启动时间和 Linux 启动标识匹配 |
| done / failed | 子进程已返回，附退出码。负值通常代表信号 |
| stop requested | 已向验证过的任务进程组发送 SIGTERM，需再次查状态 |
| unknown | 没有可靠退出码或进程身份无法匹配。先核实服务器情况，不要直接重复提交 |

独立的 Python 监护进程与 SSH 会话分离，把日志、进程身份和退出码保存在远程 ~/.local/state/pi-remote/<工作区摘要>/jobs/<ID>/。启动时显示最近 3 个任务，/jobs 最多列出 30 个。/job log 读取末尾最多 16 KiB、60 行。完整日志在任务目录的 log 文件，自行按需归档。若提交时掉线，先用原 ID 查状态。扩展不自动重试提交或写操作。

只有 /job submit 明确提交的任务具备上述恢复语义。正常前台命令取消或超时时结束本地 SSH 子进程，远程进程有可能继续。笔记本合盖后本地 Pi 不会继续推理。服务器重启、调度系统清理、强制登出清理进程等都可能终止后台任务。此功能不提供自动重跑、GPU 锁或队列调度。

## 4. 上下文、日志和项目记忆

### 4.1 先试这组命令

进入 `piw --project vllm` 后，先固定判断标准，再照常让 Pi 工作。下面的实验只记录计划，避免把待验证的判断写成结论。

```text
/pin 用单请求作基线，分别验证 GDN 与 LoRA。把已验证项、推测和待实机验证项分开。
/memory experiment GDN 混合并发复测计划。固定输入与模型版本，记录首次分歧位置。尚未跑 GPU。
/memory search experiment GDN
/ctx stats
```

正常发送一条任务，例如“只读检查现有测试，列出复现实验需要的参数，先不执行”。有较长历史之后，执行 `/ctx compact`。完成后用 `/pins` 和 `/ctx stats` 检查。退出再进入同一项目可继续最近一次会话。

```mermaid
flowchart TD
    A["当前分支的原始会话"] --> B["Pi 应用摘要和内容替换"]
    A --> C["/ctx raw 查看原文"]
    B --> D["准备下一次模型请求"]
    E["/pin 固定项"] --> D
    F["远端 Git 版本"] --> D
    G["项目记忆"] --> H["/memory search 本地检索"]
    H -->|"用户选择 /memory pin"| E
    D --> I["当前模型"]
```

### 4.2 怎么知道还有多少空间

| 输入 | 用途 |
|---|---|
| `/ctx` | Pi 的窗口用量、估计总量、工具结果缩短前后、固定项数量和最近一次探测的 Git 版本 |
| `/ctx stats` | 进一步按系统提示与工具定义、用户、助手、各工具结果、摘要、固定项与 Git 等类别列出估计 token 和占比 |
| `/ctx logs` | 当前会话分支最近 30 条内容替换，包含构建日志、重复读取和过期读取的原始 ID |
| `/ctx raw ID` | 用真实工具结果 ID 在本地翻阅文本。方向键逐行，PgUp/PgDn 翻页，g/G 首尾，q 或 Esc 退出。可在 tmux 中使用，不依赖终端滚动历史 |
| `/ctx compact` | 空闲时请求 Pi 调用当前模型，按工程交接要求压缩会话。会产生模型调用，短会话可能无可压缩的历史 |

`Pi window` 来自 Pi 的 `getContextUsage()`。刚完成压缩或模型用量未知时显示 `?`。`Context estimate` 使用 Pi 的 `estimateTokens`，基于当前摘要和保留消息、系统提示、工具、固定项及 Git 信息估算，各类占比以该估计总量为分母。工具结果的前后值只比较当前保留区间中原始记录和模型可见的结果。估计值受中文、代码、图片和供应商序列化影响，不可作为账单。`!!` 排除的输出按零计算。

### 4.3 哪些内容会自动缩短

| 场景 | 实际行为 |
|---|---|
| 常见编译或安装命令 | 仅处理模型调用的 `bash` 成功文本结果。识别 make、ninja、cmake、nvcc、pip install 等简单命令。至少 4096 个字符和 40 行，且缩短后小于原长度的 80% 才替换 |
| 诊断和指标 | 保留开头 6 行、末尾 12 行以及命中警告、精度、吞吐、延迟等规则的行。工具报错、命中错误特征、图片、复杂管道和混合命令跳过。规则可能漏掉自定义格式，重要数字请同时固定或记录 |
| 重复 `read` | 相同路径参数、起始行和范围，连续两次成功读取的文本完全相同时保留最新副本。只在替换说明更短时处理旧副本。路径不同、内容变化、不同切片、图片与失败结果不合并 |
| 远程分支或 HEAD 变化 | 每次开始处理用户任务，通过一次额外的 SSH 请求读取分支和提交。变化后提示重读，保守地将此前成功读取的纯文本结果标为过期。首次识别 Git 时，旧会话中没有版本依据的读取同样按历史处理 |
| Git 不可用 | 超时、空仓库、非仓库或没有 Git 时标为未核验，保留原远程能力。未提交修改、同一轮中途切换分支及远端 AGENTS.md 修改不自动跟踪。必要时执行 `!git status --short`、重新读取文件或重进项目 |

内容替换通过 Pi 的 `context_edit` 追加到会话。工具调用和返回仍然配对。早先的自然语言回答和历史摘要会保留，不能据此认定当前文件仍与旧版本一致。`/ctx raw` 查看 Pi 当时记录的文本，会过滤终端控制序列。Pi 1.10.0 默认工具输出限制为 2000 行或 50 KiB，超出后无法靠此命令恢复截掉的部分。需要长期保留完整编译输出时，可用 `/job submit` 并归档服务端日志。`!` 和 `/job` 输出不走模型的 bash 日志折叠。

`/ctx compact` 把目标与约束、版本与环境、已改文件、可复现实验、数值和单位、错误与日志位置、待办事项加入 Pi 的摘要要求。模型决定最终文字。Pi 负责选择保留的近期消息和执行压缩，原有自动压缩及 `/compact` 保持默认策略。固定项独立于摘要，每次普通模型请求前重新注入。

### 4.4 哪些内容能跨会话保留

| 输入 | 范围和行为 |
|---|---|
| `/pin TEXT`、`/pins`、`/unpin ID` | 当前会话分支。最多 8 条，每条最多 800 字符。分支继承分叉点之前的状态，取消固定后停止在后续请求中注入 |
| `/memory add TEXT` | 保存工作区笔记，每条最多 2000 字符。写入时探测远端 Git，只发送版本查询，不把笔记正文发往远端 |
| `/memory experiment TEXT` | 以实验类型保存，附本地生成的 UTC 时间、ID 和记录时的版本。建议手填机型、数据集、命令、基线、误差与验证状态 |
| `/memory`、`/memory search WORDS` | 在本地按文本、类型、版本、时间或 ID 检索。不区分大小写，多个空格分隔的词须全部命中。按时间倒序最多展示 20 条简要记录 |
| `/memory show ID` | 本地查看完整记录。ID 是列表第一列的 12 位字符串 |
| `/memory pin ID` | 把该记录连同来源复制到当前分支的固定项中。过长时请摘录后手动 `/pin` |
| `/memory remove ID` | 确认后删除本机项目记录。已经复制到分支的固定项单独用 `/unpin` 取消 |

`/pin` 适合必须随本次任务保留的要求，`/memory` 适合下周或新会话再查的结论。新建会话后只有项目记忆可跨会话查询。Pi 在新会话首次出现用户或助手消息时才将该会话写入磁盘，只执行 `/pin` 就退出可能丢失固定项。`/memory` 写入立即落盘。

会话和笔记位于本机同一个工作区目录的 `sessions/` 与 `memory/`，默认父目录为 `~/.pi/rw/<项目名>-<工作区摘要>/`。每条笔记单独一个 JSON 文件，新建目录权限 0700，文件权限 0600。未选择的记录不会自动发送给模型。固定项、会话和笔记均为本地明文，不要写入凭证。取消固定或删除笔记无法撤回已经发送的内容，也不会清除历史会话。

## 5. 权限与排错

连接使用系统 OpenSSH，关闭 SSH agent 转发、X11 与额外端口转发。确认你的 SSH 账户只具备所需权限。目录检查仅用于降低文件工具误写的概率。Bash 仍可执行该账户允许的任意命令，需要额外权限隔离时请在专用账号或容器内使用。模型服务可能收到源代码、项目规则和命令输出。使用公司仓库前请确认模型和数据使用权限。常规 Pi 也可能在本地会话或临时文件中记录工具输出。

远程模式使用独立的本地空目录和显式扩展，关闭自动加载的其他扩展、MCP、本地上下文、Skills 和提示模板，避免官方 ssh.ts 或其他工具同时接管命令。依赖其他扩展提供的模型也可能不可用。内置 Provider、本地登录和 models.json 仍由 Pi 管理。不要把本包 index.ts 单独放入全局扩展目录。

| 现象 | 操作 |
|---|---|
| Host key verification failed | 手动核对服务器主机密钥，避免关闭校验 |
| Permission denied | 在本地运行 ssh -oBatchMode=yes h20 pwd 排查别名、密钥、跳板机 |
| Control socket unavailable | 启动探测遇到不支持本地套接字或路径过长时，改用独立 SSH 连接。可指定较短的 PIW_STATE 或设置 multiplex 为 false |
| 不确定是否复用连接 | 运行 piw --doctor。OpenSSH master 为 active 才确认存在主连接。disabled 表示此次未启用，unavailable 需要检查路径及权限 |
| Invalid remote response | 确认非交互 SSH 登录没有额外标准输出，检查 shell 的启动脚本 |
| 看不到远端路径候选 | 先用 !pwd 检查目录，在普通消息中输入 @ 再输入目录前缀 |
| GPU unavailable | 在非交互 SSH 环境直接运行 nvidia-smi，确认驱动、PATH 和设备权限 |
| Conda 失败 | 核对远端 conda.sh 路径及 env，使用 piw --doctor --project 名称 预检 |
| 没有看到工作区标志 | 用 piw 启动，检查 Node 和 Pi 版本、扩展加载报错，避免手动运行 pi -e index.ts |

## 6. 实现与维护

```mermaid
flowchart TB
    L["piw.ts 选择工作区与会话"] --> P["本地 Pi 和 index.ts"]
    P --> M["已配置的模型服务"]
    P --> S["transport.ts 调用 OpenSSH"]
    S --> W["远端 worker.py 按请求执行"]
    W --> F["项目文件与规则"]
    W --> B["Bash 和 Conda"]
    W --> G["GPU 查询"]
    W --> J["后台进程与日志"]
```

- piw.ts 解析配置、预检目标、管理 Pi 进程和会话目录。切换项目会重新启动本地 Pi。
- index.ts 基于官方示例替换工具，处理会话钩子、路径补全、状态栏和命令。
- context.ts 注册会话钩子与 /ctx，显示统计、标记版本变化并提供原始文本翻页。
- compaction.ts 计算日志折叠与重复读取替换，向 Pi 的压缩器传入工程摘要要求。
- memory.ts 保持会话分支固定项、工作区笔记和版本探测逻辑。没有数据库、向量索引或额外服务。
- transport.ts 管理 OpenSSH 参数、信号、超时和流式输出。固定 Python 程序通过 SSH 发送，路径、文件和命令等可变数据通过标准输入的 JSON 传输。
- worker.py 使用 Python 标准库处理远程操作。每次请求单独执行，无需在服务器部署文件。只有后台任务会启动独立监护进程。

开发和验证方法见 [TESTING.md](./TESTING.md)。参考 [Pi 扩展 API](https://docs.pi.dev/latest/extensions)、[Pi 命令行](https://docs.pi.dev/latest/cli)、[OpenSSH 配置](https://man.openbsd.org/ssh_config.5) 和 [Python 子进程](https://docs.python.org/3/library/subprocess.html)。许可见 LICENSE。

升级时在新版源码目录重新运行 sh install.sh。卸载前先检查 /jobs，并按需停止任务。移除自己添加的 shell 函数，以及安装脚本创建的 ~/.local/bin/piw 链接和 ~/.local/share/pi-remote-workspace/ 文件夹即可。个人配置、会话、记忆、远程任务与日志应按需单独处理。

[返回扩展列表](../README.md)
