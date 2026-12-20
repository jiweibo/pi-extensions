# Pi Obsidian 0.3.0

把 Pi 的回答、对话记录或 AI 总结保存到本机 Obsidian 笔记库。输入 `/obsidian` 即可查看本地推荐目录，按 Enter 确认保存，按 Esc 取消。只有显式指定 `--to 目录` 才会跳过选择菜单。使用 [Remote Workspace](../pi-remote-workspace/) 时可以留在 SSH 工作区。

## 安装

在存放 Vault 的 Mac 上运行 Pi。扩展只需一个 TypeScript 文件，但必须安装并启用 Obsidian CLI，不需要额外的 Obsidian 插件或常驻服务。已用 Pi 1.10.0 测试。

以下命令安装固定版本 0.3.0，也适用于升级。已有 `index.ts` 时会询问是否覆盖。如果你修改过源码，请先备份。

```bash
(
  set -eu
  dir="$HOME/.pi/agent/extensions/pi-obsidian"
  mkdir -p "$dir"
  tmp=$(mktemp "$dir/.index.XXXXXX")
  trap 'rm -f "$tmp"' EXIT
  curl -fsSL https://raw.githubusercontent.com/jiweibo/pi-extensions/f415acfdcacfac658d3eeba6c91857d8ca8399a7/pi-obsidian/index.ts -o "$tmp"
  mv -i "$tmp" "$dir/index.ts"
)
```

- **首次安装**后按下方说明启用 Obsidian CLI。已有仓库源码时，也可以在仓库根目录执行 `sh install.sh pi-obsidian` 安装。仓库脚本默认会保留内容不同的已有文件并停止。确认要覆盖当前版本时，执行 `sh install.sh --force pi-obsidian`。
- **从 0.1.0 或 0.2.0 升级**时，在覆盖提示中输入 `y`，然后在 Pi 中执行 `/reload`。已有笔记无需迁移，扩展不再读取 `obsidian.json`、环境变量或当前目录推断 Vault。旧命令中的 `--auto` 仍然有效，可以省略。如果想保留直接写入的习惯，请加 `--to`，例如 `/obsidian --to Pi/local`。

## 配置

扩展只通过 Obsidian CLI 的 `eval` 命令读取当前活动 Vault。请完成以下准备：

1. 安装支持 CLI 的 Obsidian 桌面版。
2. 在 Obsidian 设置中启用命令行界面。
3. 保持 Obsidian 运行，并在终端确认 `obsidian` 命令可以执行。
4. 如果需要 `/obsidian --summary`，安装用户级 `obsidian-markdown` skill，并在 Pi 中执行 `/reload`。

可以用下面的命令快速检查 CLI 是否能返回当前 Vault：

```bash
obsidian eval 'code=JSON.stringify({path: app.vault?.adapter?.basePath})'
```

Pi 会从 CLI 读取 Vault 根目录和 Obsidian 的新建文件位置设置，默认目录会跟随 `newFileLocation` 和 `newFileFolderPath`。CLI 不可用、Obsidian 未运行或没有活动 Vault 时，扩展会停止并提醒安装 CLI 和 `obsidian-markdown` skill，不会写入其他目录。

如果 `obsidian` 不在 `PATH`，可以设置 `OBSIDIAN_CLI` 指向可执行文件路径。这个变量只用于定位 CLI，不提供 Vault 配置，也不能替代 Obsidian CLI。

默认目录会在基础目录后加上工作区名，例如 `Pi/local` 或 `Pi/vllm`。显式指定 `--to` 时，路径从 Vault 根目录开始，不再附加默认目录和工作区名。

**验证安装**时，启动 Pi 或执行 `/reload`。等 Pi 完成一次回答后，输入 `/obsidian 测试笔记`。在目录菜单按 Esc 可退出且不写文件，选中目录后按 Enter 则保存并显示相对路径。

## 使用

```text
/obsidian [--summary|--log] [--to "目录"] [标题]
```

| 命令 | 保存内容 | 额外模型请求 |
| --- | --- | --- |
| `/obsidian` | 最近一条完整的助手回答，保留 Markdown 正文 | 无 |
| `/obsidian --log` | 当前分支的用户问题和完整回答，按对话顺序排列 | 无 |
| `/obsidian --summary` | 结合 Obsidian 格式规范整理结论、证据和待办 | 一次独立请求 |

三个命令都可以在末尾加标题，支持空格。默认使用回答或总结中的首个一级标题。缺少标题时以及导出对话时，按类型和时间命名。笔记顶部带有标题、时间、工作区、来源、模式和标签。同名文件加 ` (2)`、` (3)` 等序号，不覆盖已有文件。

**远程开发**时，在 Mac 上启动 Pi，再用 `/ws vllm` 进入已配置的远程工作区。输入 `/obsidian GDN 精度分析` 并在菜单中选择 `默认  Pi/vllm`，笔记就会写入 Mac 上的 `My Vault/Pi/vllm/GDN 精度分析.md`。如果直接 SSH 登录服务器后才启动 Pi，扩展读写的是服务器上的文件。

如果刚用 `/recall` 找到一条历史消息，先按 Esc 或 `q` 退出 Recall，再执行 `/obsidian`。Recall 不会改变当前会话，Obsidian 也不会自动保存正在浏览的历史消息。要保存整段当前分支，请使用 `/obsidian --log`。

## 选择保存目录

回答、总结和对话记录都默认推荐目录。要直接保存，在标题之前加 `--to` 和目标目录。指定的目录只对本次生效，工作区仍记录在笔记属性中。`--auto` 和 `--to` 不能同时使用。

| 示例 | 结果 |
| --- | --- |
| `/obsidian GDN 精度分析` | 根据标题和最近回答推荐目录，等待确认 |
| `/obsidian --summary` | 先生成总结，再根据总结推荐目录，等待确认 |
| `/obsidian --log` | 根据当前分支的对话记录推荐目录，等待确认 |
| `/obsidian --to 技术/vLLM GDN 精度分析` | 直接写入 `技术/vLLM/GDN 精度分析.md` |
| `/obsidian --summary --to 技术/vLLM 复盘` | 生成总结后直接写入 `技术/vLLM/复盘.md` |
| `/obsidian --log --to "项目/AI Infra" 排查记录` | 直接写入 `项目/AI Infra/排查记录.md` |
| `/obsidian --to . 今日小结` | 写入 Vault 根目录 |

**指定目录**时，路径从 Vault 根目录开始，不再附加 `Pi` 或工作区名。带空格的目录用引号包裹。扩展会创建不存在的子目录，拒绝绝对路径、`..`、隐藏目录和归档目录中的符号链接。

**推荐目录**时，扩展在本地比较标题、正文与现有目录名、Markdown 文件名。标题和一级标题的关键词权重更高。菜单按相关性列出最多五个推荐目录，用 ↑↓ 选择，按 Enter 确认，按 Esc 取消。还可以选默认位置或输入新目录。没有匹配时只显示后两项。

**目录推荐在本机完成。** 扩展不读取已有笔记正文，也不把扫描到的目录名和笔记名发送给模型。指定 `--to` 时跳过推荐扫描。`--summary` 会先调用一次当前模型生成总结。在目录菜单按 Esc 可以取消写入，此时总结请求已经完成。

推荐依据是关键词重合，可能遗漏同义词或不同语言的目录。单次最多检查 1,000 个目录和 20,000 个条目。正文超过 64,000 个字符时取首尾各 32,000 个字符用于匹配，不影响实际保存的内容。扫描受限时菜单会提示。

## 启用 AI 总结

只有 `--summary` 需要当前模型和本机用户级 [obsidian-markdown](https://github.com/obsidianmd/obsidian-skills/tree/43d0e1faa2c671b07264cfd5e2406d6f5745eba5/plugins/obsidian/skills/obsidian-markdown)。如果 Pi 已识别该用户级资源，可以跳过安装。以下命令使用固定的官方版本，目标已存在时停止。

```bash
(
  set -eu
  ref=43d0e1faa2c671b07264cfd5e2406d6f5745eba5
  dir="$HOME/.pi/agent/skills/obsidian-markdown"
  if [ -e "$dir" ] || [ -L "$dir" ]; then echo "Already exists: $dir" >&2; exit 1; fi
  mkdir -p "$HOME/.pi/agent/skills"
  tmp=$(mktemp -d "$HOME/.pi/agent/.obsidian-markdown.XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  mkdir "$tmp/references"
  for file in SKILL.md references/PROPERTIES.md references/CALLOUTS.md references/EMBEDS.md; do
    curl -fsSL "https://raw.githubusercontent.com/obsidianmd/obsidian-skills/$ref/plugins/obsidian/skills/obsidian-markdown/$file" -o "$tmp/$file"
  done
  mv "$tmp" "$dir"
)
```

安装后执行 `/reload`。扩展从 Pi 发现的用户级 `SKILL.md` 读取格式说明，不执行其中的脚本，不加载项目提供的同名说明。总结过程中按 Esc 可取消。模型报错、输出被截断、会话或分支改变时，不生成笔记。长对话如果超出模型上下文，可用 `--log` 保存原记录。

## 数据范围

- 只有你主动执行 `/obsidian` 命令时才写文件。扩展不注册模型工具，也不会让 SSH 工具访问本地 Vault。
- 对话和总结使用当前分支保留的文本，包括压缩前的原始问答，并遵循消息的上下文编辑和移除记录。跳过其他分支、系统提示、思考块、工具调用、Shell 输出、图片和未完成的回答。
- `--summary` 将筛选后的问答与格式说明发给 Pi 当前模型，可能产生费用。请求不提供工具，不附加 Vault 路径和远端项目文件，不将总结插回当前会话。用户或助手正文中的代码和敏感信息仍可能出现，请在归档前检查。使用同步笔记库时，文件会按该库的同步设置处理。

## 卸载

将 `pi-obsidian` 目录移出扩展目录并执行 `/reload`。已有笔记和配置不会删除。

[测试说明](./tests/README.md) · [返回扩展列表](../README.md)
