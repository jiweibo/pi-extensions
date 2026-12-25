# Pi Remote Workspace v0.6.001

在本机运行 `pi`，用 `/ws` 切换本地和 SSH 项目。每个工作区都可以保留多份 Pi 会话。想继续最近任务用 `/ws vllm`，想只查看 vllm 的历史会话用 `/ws vllm --resume`，想在当前工作区重新开始用 `/ws --new`。

## 安装

发布版本以 `v0.6.xxx` 显示，补丁号补齐三位。npm 的 version 使用对应的无前导零格式，例如 `0.6.1`。

本机需要 Pi 和 OpenSSH。服务器需要 Python 3 和 Bash，无需安装 Pi 或常驻服务。扩展在 Pi 1.10.0 上测试。

用 Git 确定当前 main 的提交，再用 curl 安装。六个文件全部下载成功后才会安装。若目标目录已存在，命令会停止，请先查看[更新说明](#更新和卸载)。

```bash
(
  set -eu
  ref=$(git ls-remote https://github.com/jiweibo/pi-extensions.git refs/heads/main | cut -f1)
  test "${#ref}" = 40
  dir="$HOME/.pi/agent/extensions/pi-remote-workspace"
  if [ -e "$dir" ] || [ -L "$dir" ]; then echo "Already exists: $dir" >&2; exit 1; fi
  mkdir -p "$HOME/.pi/agent/extensions"
  tmp=$(mktemp -d "$HOME/.pi/agent/.remote.XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  for file in index.ts local.ts capabilities.ts permissions.ts transport.ts worker.py; do
    curl -fsSL "https://raw.githubusercontent.com/jiweibo/pi-extensions/$ref/pi-remote-workspace/$file" -o "$tmp/$file"
  done
  mv "$tmp" "$dir"
)
```

已有源码时，也可以在仓库根目录执行以下命令。

```bash
sh install.sh pi-remote-workspace
```

仓库安装脚本默认保留内容不同的已有文件并停止。确认要更新当前版本时，使用 `sh install.sh --force pi-remote-workspace`。它只覆盖扩展目录中的普通文件，符号链接和其他非普通文件仍会停止安装。

两种方式都会将 `index.ts`、`local.ts`、`capabilities.ts`、`permissions.ts`、`transport.ts`、`worker.py` 放入 `~/.pi/agent/extensions/pi-remote-workspace/`。无需修改 PATH 或安装 npm 依赖。运行中的 Pi 可执行 `/reload`。

## 配置

先在 `~/.ssh/config` 设置 SSH 别名、端口、身份文件、跳板机或连接复用。手动连接一次，核对主机密钥，并确认可以免交互执行命令。远端需要 Bash 和 Python 3。Worker 会优先检查配置中的 `python`，然后检查工作区下的 `.venv`、`venv`、`.env`，最后检查 SSH 非交互环境 PATH 中的 `python3` 和 `python`。

```bash
ssh dev-server
# 退出 SSH 后在本机验证
ssh -o BatchMode=yes dev-server 'if command -v python3 >/dev/null 2>&1; then command -v python3; elif command -v python >/dev/null 2>&1 && python -c "import sys; raise SystemExit(sys.version_info[0] != 3)" >/dev/null 2>&1; then command -v python; else echo "Python 3 is required" >&2; exit 1; fi; command -v bash; cd /workspace/vllm; pwd'
```

在本机创建 `~/.pi/agent/workspaces.json`，将示例中的主机和目录换成你的实际值。使用自定义 Pi agent 目录时，将配置放在该目录下。

```json
{
  "vllm": { "host": "dev-server", "root": "/workspace/vllm" },
  "mma":  { "host": "dev-server", "root": "/workspace/MMA" }
}
```

`host` 可填 SSH 别名或 `user@host`。`root` 必须是已有的远端项目绝对路径，不能是 `/`。工作区名称可用英文字母、数字、下划线、点和连字符，首字符须为字母、数字或下划线。`python` 是可选的 Python 3 可执行文件路径或命令名，适合 Conda、模块环境或非标准安装路径。配置后会优先使用它，例如：

```json
{
  "6000d-vllm": {
    "host": "6000d-gpu",
    "root": "/workspace/vllm",
    "python": "/opt/conda/envs/vllm/bin/python"
  }
}
```

`local` 保留给本地。未配置时可以正常使用本地 Pi。工作区下的虚拟环境按以下路径自动检查：`.venv/bin/python3`、`.venv/bin/python`、`venv/bin/python3`、`venv/bin/python`、`.env/bin/python3` 和 `.env/bin/python`。所有候选都会先验证 Python 主版本为 3。

### 排查工作区配置错误

配置文件名是 **`workspaces.json`**。如果只找到 `workspace.json`，Pi 会提示改名，不会读取它来连接主机。两份文件同时存在时只使用复数文件名。未配置远程工作区时，本地启动不报错。

终端启动或执行 `/ws` 时会检查配置，错误提示中包含实际文件路径。JSON 语法错误会尽可能标出行列，字段错误会一起列出。比如 `6000d-vllm` 使用了相对路径并直接填写端口时，会看到下面两条提示。

- `6000d-vllm.root` 应为远端绝对路径，例如 `/workspace/vllm`。
- `6000d-vllm.port` 不支持，请在 `~/.ssh/config` 中设置端口。

工作区名不能重复。同一工作区内，每个字段只能写一次，`"host"` 和 `"ho\u0073t"` 也算同名。不同工作区可以使用相同的字段和 SSH 别名。

发现重复键时，Pi 会指出两处键名起始双引号的位置，行列从 1 开始。例如，`字段「vllm.host」重复` 时，请核对两处目标，只保留正确的一项。如果同名工作区指向不同项目，请为它们分别命名。

文件有误时不会切换工作区或尝试连接新主机。保存修正后重新运行 `/ws`。如果恢复远程会话时底栏显示 `SSH unavailable · 工作区名 · 配置错误`，远端工具会保持禁用。修复后执行 `/reload`，也可以直接执行 `/ws local` 返回本地。

### SSH 密码与认证

新建或直接切换到远程工作区前（显式恢复时在选择历史会话后），扩展会先用 `BatchMode=yes` 检查密钥、SSH agent 和主机连接。如果 SSH 返回需要 `password` 或 `keyboard-interactive`，Pi 会打开密码输入框。输入内容以掩码显示，不会写入 `workspaces.json`、Pi 会话或远端项目，只在当前 Pi 进程内缓存，直到退出或重新加载扩展。密码错误最多重新输入三次。

推荐优先使用 SSH key 和 agent。这样可以避免每次启动 Pi 输入密码，也能把私钥口令交给系统钥匙串或 agent 管理。

```bash
ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519
ssh-add ~/.ssh/id_ed25519
ssh dev-server 'true'
```

认证预检的总时限默认是 12 秒；`ConnectTimeout=8` 只限制 TCP 建连。调用方可以用 `AbortSignal` 取消一次预检，超时和取消都会终止本地 `ssh` 子进程并删除临时 `SSH_ASKPASS` 文件。扩展的密码流程最多三次，每次传给 OpenSSH 的 `NumberOfPasswordPrompts=1`，同时将 `ConnectionAttempts` 固定为 1，避免 OpenSSH 内部重试和扩展外层重试相乘。主机密钥、密码认证、密钥认证、网络不可达、协议、启动失败、超时和取消会保留为不同的内部故障类别，便于诊断；这些类别不会改变 `/ws` 的交互。

`SSH_AUTH_SOCK` 会随本地 Pi 进程传给 OpenSSH。`-oForwardAgent=no` 只禁止把 agent 转发到远端，不影响本地 agent 参与认证。扩展不读取、修改或生成个人 SSH 配置，也不自行创建持久连接。如果你的 `~/.ssh/config` 已配置 `ControlMaster auto`、`ControlPersist` 和合适的 `ControlPath`，每次 `ssh` 调用会由 OpenSSH 自行复用连接；首次认证由 master 连接完成，后续预检和 worker 调用可能不再触发 askpass。这种复用的 socket 生命周期、权限和失效重连仍由 OpenSSH 配置负责。

不要把 SSH 密码写入 `workspaces.json`，也不要在 `host` 中拼接密码。扩展不会使用 `sshpass`，密码通过临时 `SSH_ASKPASS` 交给 OpenSSH，临时文件在认证进程结束后删除。

## 本地 Skill 与离线恢复

`/resume`、`pi -c` 和 `/ws vllm --resume` 都会先核对工作区名称、主机和目录。选择历史会话后再进行 SSH 认证。取消密码输入或连接失败时，会话进入 **Offline**，可以继续讨论历史、执行已授权的本地查询和使用 `/obsidian`。SSH 离线不代表模型离线，模型仍需自己的登录态和网络。

- 远端不可用时禁用四个项目工具、`!`、`!!` 和远端文件补全。不会在本机重放命令。
- 修复网络或登录后运行 `/ws reconnect`。它在当前会话重新加载 Pi 扩展和配置，检查 SSH 并刷新项目规则。若已有工作区名为 `reconnect`，改用 `/ws --reconnect`。
- 配置损坏、绑定不匹配时两端工具都禁用。先核对目标，再执行 `/reload`。直接切换到另一工作区或新建会话仍会先检查 SSH。

### 自动发现与授权

只需保留原有工作区的 `host`、`root` 和可选的 `python`。从试用过手动路由的版本升级时，请删除 `workspaces.json` 顶层的旧 `skillRouting` 配置。扩展不读取旧规则，也不会把它们转换成授权。普通工作区无须改动。

例如，在远端会话中输入“查一下知识库里的性能报告，再在当前项目跑测试”。Pi 可以在本机调用文档 CLI，并在远端运行测试。哪怕这两步出自同一个 Skill，也可以分别选用两端工具。

```mermaid
flowchart TD
    A["当前会话"] --> B{"当前操作"}
    B -->|"项目开发"| C["SSH 文件和 Bash"]
    B -->|"本机查询或写入"| D["匹配已发现的程序和内置参数模板"]
    D -->|"请求不匹配"| E["拒绝执行"]
    D -->|"只读授权已生效"| F["本机 CLI"]
    D -->|"未授权或写入"| G["显示命令并请求确认"]
    G -->|"同意"| F
    G -->|"拒绝或取消"| E
```

- **发现**。扩展在每轮请求前刷新 CLI 和用户级 Skill。新放入 `~/.pi/agent/skills/` 或 `~/.agents/skills/` 的标准一级 Skill 目录可在下一轮发现。Pi 自身的斜杠菜单、嵌套包和自定义搜索路径仍可用 `/reload` 刷新。发现时不运行程序、不读取凭证、不测试登录。
- **执行**。模型通过 `local_skill_read` 读取用户级 Skill 入口和 `references/*.md`（含子目录，每个文件上限 64 KiB）。`local_exec` 只接受程序名与分开的参数数组，例如 `{"command":"gh","args":["pr","view","12","--repo","owner/repo"]}`。普通 `bash`、文件工具和手动 `!` 始终指向远端。不会自动改用另一端重试。
- **授权**。首次只读查询可选允许本次、始终允许这类只读操作或拒绝。持久授权覆盖当前工作区同一程序和参数模板的其他查询值，可能包括其他文档或仓库。更换工作区、目标、程序路径或程序文件需要重新授权。写入每次确认，非交互模式不执行本机 CLI。
- **撤销**。运行 `/ws permissions` 查看已记住的操作，选择一条并确认撤销。若有同名工作区，请用 `/ws --permissions`。每条授权单独保存在 Pi 用户目录的 `pi-remote-workspace/permissions/` 下，不保存查询内容、CLI 输出或令牌。
- **登录失效**。出现认证提示时在本机重新登录对应 CLI，再发起操作。执行结果可能进入模型上下文。仅在可信工作区为可信程序记住只读授权。

| 本地入口 | 支持的操作 |
| --- | --- |
| SmartWork | 用户安装包内的 `smartwork-shared/assets/dws-unix.sh`，支持文档搜索、读取 Cooper 或知识库页面、列知识库和创建协作文档。仅在授权后调用包装脚本，脚本可能自行更新客户端 |
| Cooper | 通过上述 SmartWork 文档入口，或通过已配置 Cooper 的 `mcporter` 读取正文、列空间 |
| GitHub CLI | `gh pr list`、`gh pr view`、`gh pr create`，显式指定仓库，创建时提供已推送分支、标题与正文 |
| Obsidian | 查询 Vault 路径、搜索、读取和创建笔记。保存对话仍可使用独立的 `/obsidian` |
| skillshare | `list --json` 和 `status --json` |

其余 CLI 从本地 PATH 的绝对目录查找。只有[内置操作](./capabilities.ts)支持的参数组合可运行，无通用本机 Shell。CLI 使用本机环境，限时 15 秒，输出上限 256 KiB。只读授权允许多次查询，不保证第三方应用完全不写入缓存。使用方式与限制适用于已校验的远端会话，本地 Pi 会话的原生工具行为不变。

## 日常使用

从常用的本地目录运行 `pi`。在 Pi 里逐行操作，等状态栏出现 `SSH vllm · dev-server:/workspace/vllm` 后，再执行远程命令。

```text
/ws vllm
!hostname
!pwd
```

| 操作 | 效果 |
| --- | --- |
| `/ws` | 选择本地或已配置的工作区 |
| `/ws permissions` | 查看、撤销已记住的本机查询授权 |
| `/ws reconnect` | 在当前会话重新认证并刷新远端项目上下文 |
| `/ws mma` | 检查 SSH 与项目目录，恢复该工作区最近的会话。首次进入时新建会话 |
| `/ws vllm` | 切回 vllm，继续最近的对话。重复选择当前工作区时保持原会话 |
| `/ws --new` | 在当前工作区新建会话。保留主机、目录和项目文件，旧对话单独保存 |
| `/ws vllm --new` | 直接进入 vllm 的全新会话，跳过历史会话查找 |
| `/ws vllm --resume` | 只列出 vllm 的历史会话，选择后直接恢复 |
| `/ws local --new` | 在本地新建会话，与 Pi 原生 `/new` 一样不带 SSH 绑定 |
| `/ws local` | 回到当前启动目录最近的本地会话。没有记录时新建 |
| `Esc` | 中断正在运行的远端命令，保留当前会话和 SSH 工作区 |
| `/quit` | 退出 Pi。另装 [Exit](../pi-exit/) 后也可以用 `/exit` |
| 在终端执行 `pi -c` | 从同一启动目录继续最近保存的 Pi 会话，包含远程工作区绑定 |

**在远端开新对话请用 `/ws --new`。** Pi 原生 `/new` 会回到本地。需要只查看某个工作区的历史会话时，执行 `/ws vllm --resume`，扩展会过滤出工作区名、主机和项目根目录都匹配的会话，选择后直接恢复。Pi 原生 `/resume` 仍然用于查看当前启动目录下的全部会话。恢复后请核对状态栏中的 SSH 目标。

### 识别当前工作区

状态栏一次只显示一种状态。下面是 Pi 深色和浅色主题的示例，实际颜色取决于主题和终端。

![深色和浅色主题下的连接中、已绑定和不可用状态](./docs/status.svg)

- **连接中**使用警告色。切换前的检查失败或取消选择时，状态栏会恢复原工作区。
- **已绑定**在有本地 Skill 工具时附加 `Hybrid`，用主题强调色加粗 `SSH 工作区名`，后面显示主机和远端项目根目录。窗口较窄时，Pi 从右侧截断。
- **会话中断线**时，底栏用错误色显示原因，例如 `SSH unavailable · vllm · 网络异常`。连接恢复后自动显示原工作区。需要立即检查时，运行 `/ws vllm`（换成当前工作区名），会话和历史保持不变。
- **启动时不可用**会显示 `SSH unavailable · vllm`，已校验的会话保留对话和本地能力。检查连接后执行 `/ws --reconnect`。

命令、文件操作和 `@` 补全遇到明确的 SSH 错误时会直接更新底栏。距上次连接结果 15 秒后，Pi 终端会用 `ssh … true` 检查当前远端，最多等待 8 秒。检查只验证 SSH 能否执行命令，不读取项目文件。普通命令报错、文件不存在、按 Esc 取消均不会触发断线提示。扩展不会自动重放操作，也不会回退到本机。

后台检查沿用当前会话的认证方式。密码登录会复用内存中的密码，认证失败后暂停自动检查，不弹窗或反复尝试。请修复认证后执行 `/ws --reconnect`。切换工作区、重新加载或退出会停止原会话的检查。本地和 RPC 会话不启动后台检查。

### 中断远端任务

在远程工作区运行前台任务时，按一次 **Esc**。模型调用的 `bash` 和手动输入的 `!`、`!!` 都沿用 Pi 的中断键。若改过快捷键，可用 `/hotkeys` 查看。命令超时也会触发同样的清理流程。

例如，运行下面的第一条命令，看到 PID 和进程组号后按 Esc。回到输入框后执行第二条，确认仍在原来的远端目录。

```text
!ps -o pid,pgid,comm -p $$; exec sleep 60
!pwd
```

扩展为每条 Bash 命令创建独立的进程组。取消时，本地通过原 SSH 通道通知远端，远端先向该组发送 `SIGTERM`，等待 750 毫秒后再向仍在组内的进程发送 `SIGKILL`。无需再次登录，也不会按进程名或 GPU 编号清理其他任务。已写入的文件会保留。

**需要确认 GPU 是否释放时**，可用 `!nvidia-smi` 核对任务 PID。若取消后 3 秒内 SSH 仍未结束，扩展会终止本次本地 SSH 客户端。看到“未确认远端进程组已停止”时，请在连接恢复后检查实际进程状态。

中断范围限于当前命令的进程组。通过 `setsid`、独立的 tmux 会话、systemd 或作业调度器启动的任务可能已脱离该组，请在相应的管理工具中停止。希望按 Esc 停止的 GPU 测试应直接以前台命令运行。

### 远端项目规则和记忆

同一远端项目的会话共用项目文件，消息和工具结果分别保存。扩展在进入、恢复、新建远程会话及执行 `/reload` 时，重新读取远端项目根目录中的 UTF-8 文件。普通对话轮次使用已读取的内容。使用 `/ws NAME --resume` 恢复时，扩展依据会话中的工作区标记重新绑定工具和项目上下文。

| 文件 | 用途 | 自动加载规则 |
| --- | --- | --- |
| `AGENTS.md`、`agents.md` | 开发规范、构建方法、约束 | 优先读取大写文件。仅在缺少大写文件时读取小写文件。上限 64 KiB |
| `MEMORY.md` | 项目决策、已验证的结论、待确认事项 | 作为背景资料单独载入。上限 16 KiB，超限或读取失败时提示并跳过整个文件 |
| `.pi/memory/*.md` 等其他文件 | 详细实验记录、性能日志 | 根据任务需要用远端 `read` 读取，不自动扫描目录 |

文件都可以省略。规则文件过大、解码失败或路径越出项目时，扩展会阻止进入该目标，避免在缺失项目约束的情况下继续。记忆文件超过自动加载上限时，仍可用远端工具按需查看。项目文件会随模型请求发送，勿在其中存放凭证。

扩展不会自行改写记忆。下面是一条可以直接发给 Pi 的写入请求。

> 将本次验证过的结论追加到 MEMORY.md，保留已有内容。把完整实验步骤写入 .pi/memory/experiments.md。

写入后可用 `/reload` 刷新当前会话的项目资料，也可用 `/ws --new` 在新对话中复用。新会话沿用项目文件，不复制旧对话。

### 上下文如何切换

```mermaid
flowchart TD
    Start["/ws 选择目标"] --> Choice{"目标位置"}
    Choice -->|远端新建或切换| SSH["验证 SSH 和项目目录"]
    SSH -->|失败| Stay["留在当前会话"]
    SSH -->|成功| Mode{"参数"}
    Choice -->|本地| Mode
    Mode -->|--new| Create["新建会话"]
    Choice -->|--resume| Filter["过滤目标工作区会话"]
    Mode -->|无参数| Lookup["查找目标最近的 Pi 会话"]
    Lookup -->|有记录| Resume["恢复对话"]
    Lookup -->|首次使用| Create
    Filter -->|选择| Resume
    Filter -->|无匹配| Stay
    Resume --> Bind["绑定工具，刷新远端规则和记忆"]
    Create --> Bind
```

Pi 按本地启动目录保存历史。扩展在远程会话中记录工作区名、主机和目录，三项都相同才恢复该对话。Pi 原生管理历史、分支、压缩和全局 `/resume` 选择器。`/ws NAME --resume` 会读取当前启动目录中的会话文件，过滤出三项标记都匹配的会话，再由扩展选择并直接恢复。没有匹配项时不会创建临时会话，也不会自动回退到本地。刚切换但还没发送对话消息时，Pi 可能尚未保存新会话，`pi -c` 会继续上一份已保存的会话。`/ws` 需要支持持久化的交互终端，请在空闲时切换。

- **本地**会话使用原有工具。直接运行 `pi` 或使用 `/new` 新建无工作区标记的会话，默认在本地操作。
- **远程**会话的 `read`、`write`、`edit`、`bash`、`!` 和 `@` 路径补全指向远端。文件工具限制在项目内，Shell 具有该 SSH 账户的权限。每次命令启动独立 Bash，`cd` 和 `export` 只影响当前命令。若提示 Python 3 不存在，请检查工作区下的虚拟环境路径，或在 `workspaces.json` 中填写 `python` 的绝对路径。没有 Python 3 时，扩展会列出已检查的路径。
- **连接失败**时，远程操作不会自动改在本机执行。恢复会话时如出现 `SSH unavailable`，请检查连接和配置后执行 `/reload`，或用 `/ws local` 返回本地。若配置中原主机或目录已改变，`/ws --new` 会停止。核对新目标后，显式使用 `/ws 名称 --new`。
- **扩展边界**。Pi 进程和其他扩展仍在本地运行。请勿同时加载其他接管相同工具或 `!` 的扩展。远端项目规则、代码和命令输出可能发送给所选模型服务，只连接可信项目。

## 更新和卸载

启用远端中断时，请在 Pi 空闲时从同一次提交一起更新 `local.ts`、`capabilities.ts`、`permissions.ts`、`transport.ts`、`worker.py` 和 `index.ts`，再执行 `/reload`。本地和远端处理程序使用配套的输入格式，无需更改 `workspaces.json` 或在服务器上安装软件。

从 v0.4.0 更新时，保留已有的 `workspaces.json` 和 Pi 会话。先在 Pi 中执行 `/ws local` 并退出。将 `~/.pi/agent/extensions/pi-remote-workspace/` 移到扩展目录外即完成卸载。使用仓库安装脚本更新时，执行 `sh install.sh --force pi-remote-workspace` 覆盖六个扩展文件。卸载或禁用扩展后，Pi 不会识别远程绑定，请勿在这种状态下续用远程会话执行命令。

[测试说明](./TESTING.md) · [配置示例](./workspaces.example.json) · [Pi 官方 SSH 示例](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/extensions/ssh.ts) · [返回扩展列表](../README.md)
