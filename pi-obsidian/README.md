# Pi Obsidian 0.2.0

在 Pi 交互终端里，把最近一次回答、当前分支的对话记录或 AI 总结保存到本机 Obsidian 笔记库。支持独立使用，也可以在 [Remote Workspace](../pi-remote-workspace/) 的 SSH 会话里直接保存，无需切换工作区。

## 安装

在存放 Vault 的 Mac 上运行 Pi。扩展只需一个 TypeScript 文件，无需额外的 CLI、Obsidian 插件或常驻服务。已用 Pi 1.10.0 测试。

用 curl 安装，已有 `index.ts` 时会询问是否覆盖。

```bash
dir="$HOME/.pi/agent/extensions/pi-obsidian"
curl -fsSL --create-dirs \
  https://raw.githubusercontent.com/jiweibo/pi-extensions/c77cd2d4630e88a5d40dd005aaccb962c44fbf00/pi-obsidian/index.ts \
  -o "$dir/index.ts.part" && mv -i "$dir/index.ts.part" "$dir/index.ts"
```

已有源码时，也可以在仓库根目录执行 `sh install.sh pi-obsidian`。安装后启动 Pi 或执行 `/reload`。

## 配置

在本机创建 `~/.pi/agent/obsidian.json`，将示例中的 `vault` 改成已有笔记库的根目录。可用绝对路径或 `~/`。如果 Pi 使用自定义 agent 目录，配置文件也放在该目录下。

```json
{
  "vault": "~/Documents/My Vault",
  "folder": "Pi"
}
```

`folder` 是默认归档位置，省略时使用 `Pi`。不指定目录时，扩展在它下面按工作区归档。使用 `--to` 或 `--auto` 可以直接保存到同一个 Vault 的其他目录，无需修改配置。

## 使用

| 命令 | 保存内容 | 额外模型请求 |
| --- | --- | --- |
| `/obsidian` | 最近一条完整的助手回答，保留 Markdown 正文 | 无 |
| `/obsidian --log` | 当前分支的用户问题和完整回答，按对话顺序排列 | 无 |
| `/obsidian --summary` | 结合 Obsidian 格式规范整理结论、证据和待办 | 一次独立请求 |

三个命令都可以在末尾加标题，支持空格。默认使用回答或总结中的首个一级标题。缺少标题时以及导出对话时，按类型和时间命名。笔记顶部带有标题、时间、工作区、来源、模式和标签。同名文件加 ` (2)`、` (3)` 等序号，不覆盖已有文件。

例如，在 `/ws vllm` 中完成一次精度问题分析后，按需执行以下任一命令。

```text
/obsidian GDN 精度分析
/obsidian --log GDN 排查过程
/obsidian --summary GDN 精度复盘
```

第一个命令会写入 `My Vault/Pi/vllm/GDN 精度分析.md`。本地会话写入 `My Vault/Pi/local/`。成功后 Pi 显示相对于笔记库的路径。若在终端里直接 SSH 登录服务器后才启动 Pi，文件会写到那台服务器。要保存到 Mac，须在 Mac 上启动 Pi，再用 `/ws` 进入远程项目。

## 选择保存目录

在标题之前加 `--to` 或 `--auto`，两者任选其一。都可以和 `--summary` 或 `--log` 一起使用。目录选择只对本次保存生效，工作区仍记录在笔记属性中。

| 示例 | 结果 |
| --- | --- |
| `/obsidian --to 技术/vLLM GDN 精度分析` | 直接写入 `技术/vLLM/GDN 精度分析.md` |
| `/obsidian --log --to "项目/AI Infra" 排查记录` | 直接写入 `项目/AI Infra/排查记录.md` |
| `/obsidian --to . 今日小结` | 写入 Vault 根目录 |
| `/obsidian --auto GDN 精度分析` | 根据标题和最近回答推荐目录 |
| `/obsidian --summary --auto` | 先生成总结，再根据总结推荐目录 |

**指定目录**时，路径从 Vault 根目录开始，不再附加 `Pi` 或工作区名。带空格的目录用引号包裹。扩展会创建不存在的子目录，拒绝绝对路径、`..`、隐藏目录和归档目录中的符号链接。

**推荐目录**时，扩展在本地比较待保存文本与现有目录名、Markdown 文件名。标题和一级标题的关键词权重更高。用 ↑↓ 选择最多五个候选中的一个，按 Enter 确认，按 Esc 取消。也可以选默认位置或输入新目录。没有匹配时只显示后两项。

推荐依据是关键词重合，可能遗漏同义词或不同语言的目录。扩展不读取已有笔记正文，不把扫描到的名称发给模型，也不增加模型调用。仅 `--auto` 扫描目录。单次最多检查 1,000 个目录和 20,000 个条目，正文超过 64,000 个字符时取首尾各 32,000 个字符用于匹配，不影响实际保存的内容。扫描受限时菜单会提示。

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

更新时可以重新运行扩展的 curl 命令。卸载时将 `pi-obsidian` 目录移出扩展目录并执行 `/reload`。已有笔记和配置不会删除。

[测试说明](./tests/README.md) · [返回扩展列表](../README.md)
