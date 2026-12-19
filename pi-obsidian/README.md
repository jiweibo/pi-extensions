# Pi Obsidian 0.3.0

把 Pi 的回答、对话记录或 AI 总结保存到本机 Obsidian 笔记库。输入 `/obsidian` 即可查看本地推荐目录，按 Enter 确认保存，按 Esc 取消。只有显式指定 `--to 目录` 才会跳过选择菜单。使用 [Remote Workspace](../pi-remote-workspace/) 时可以留在 SSH 工作区。

## 安装

在存放 Vault 的 Mac 上运行 Pi。扩展由 \`index.ts\`、本地推荐模块 \`recommendation.mjs\` 和 TypeScript 声明组成；不需要额外 CLI、Obsidian 插件或常驻服务。已用 Pi 1.10.0 测试。

以下命令安装本次功能分支的三个文件，也可用于升级。下载完成后逐个询问是否覆盖已有文件；如果修改过源码，请先备份。

\`\`\`bash
(
  set -eu
  dir="$HOME/.pi/agent/extensions/pi-obsidian"
  ref=feat/pi-obsidian-recommendation-v2
  mkdir -p "$dir"
  tmp=$(mktemp -d "$dir/.install.XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  for file in index.ts recommendation.mjs recommendation.d.mts; do
    curl -fsSL "https://raw.githubusercontent.com/jiweibo/pi-extensions/$ref/pi-obsidian/$file" -o "$tmp/$file"
  done
  for file in index.ts recommendation.mjs recommendation.d.mts; do
    mv -i "$tmp/$file" "$dir/$file"
  done
)
\`\`\`

- **首次安装**后按下方说明配置笔记库。已有仓库源码时，也可以在仓库根目录执行 \`sh install.sh pi-obsidian\` 安装。脚本会保留内容不同的已有文件并停止。
- **升级**时，按提示覆盖三个扩展文件，然后在 Pi 中执行 \`/reload\`。原有的 \`obsidian.json\` 和笔记无需迁移。

## 配置

在本机创建 `~/.pi/agent/obsidian.json`，将示例中的 `vault` 改成已有笔记库的根目录。可用绝对路径或 `~/`。如果 Pi 使用自定义 agent 目录，配置文件也放在该目录下。

```json
{
  "vault": "~/Documents/My Vault",
  "folder": "Pi"
}
```

`folder` 决定菜单中的默认位置，省略时使用 `Pi`。扩展会在它后面加上工作区名，例如 `Pi/local` 或 `Pi/vllm`。即使没有匹配的推荐目录，也会等你确认默认位置或输入其他目录。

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

**推荐目录**时，扩展在本地比较标题、一级标题、正文关键词与目录名、Markdown 文件名。菜单按相关性列出最多五个候选，用 ↑↓ 选择，按 Enter 确认，按 Esc 取消。还可以选默认位置或输入新目录。没有匹配时只显示后两项。

匹配采用三层组合：

1. **术语归一化**：NFKC、大小写统一、CamelCase 拆分，并保留相邻英文词组合。因此 \`KV Cache\` 与 \`KVCache\`、\`CUDA Graph\` 与 \`CudaGraph\` 可以得到相同的规范词项。
2. **字符 N-gram 兜底**：对标题和一级标题中的词计算字符 bigram/trigram Dice 相似度，阈值为 0.55；只对焦点词做模糊匹配，控制扫描成本并减少正文噪声。
3. **关键词加权**：标题/一级标题权重为 4，正文为 1；目录名权重为 2，笔记文件名为 1；再按词项在候选名称中的稀有程度加权，父目录只提供较小的上下文分。

**目录推荐在本机完成。** 扩展只读取目录项和 Markdown 文件名，不打开已有笔记正文，也不把扫描到的目录名和笔记名发送给模型。指定 \`--to\` 时跳过推荐扫描。 \`--summary\` 会先调用一次当前模型生成总结。在目录菜单按 Esc 可以取消写入，此时总结请求已经完成。

单次最多检查 1,000 个目录和 20,000 个条目。正文超过 64,000 个字符时取首尾各 32,000 个字符用于匹配，不影响实际保存的内容。扫描受限时菜单会提示。

**离线对比基准**：从仓库根目录运行 \`node pi-obsidian/tests/recommendation-benchmark.mjs\`，使用合成目录比较术语归一化、字符 N-gram、关键词加权和组合方案的 Top-1、Top-5 与扫描耗时；不会访问真实 Vault。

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
