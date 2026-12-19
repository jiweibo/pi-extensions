# Pi Obsidian 测试

以下命令均从仓库根目录执行。测试使用临时 HOME、临时 Vault 和模拟模型，不用个人 API Key 或真实笔记。

## 交互与 SSH

使用 Pi 1.10.0、Python 3 和 pexpect。普通模式和全屏模式都可在本地运行。

```bash
python3 pi-obsidian/tests/test_ui.py --mode regular
python3 pi-obsidian/tests/test_ui.py --mode fullscreen
```

在允许启动临时 sshd 的非 root Linux 环境中，加 `--ssh` 验证远程开发。测试复用仓库中的回环 SSH 夹具，使用临时密钥和仅监听 127.0.0.1 的服务。需要 OpenSSH 客户端、sshd 和 ssh-keygen。

```bash
python3 pi-obsidian/tests/test_ui.py --mode regular --ssh
python3 pi-obsidian/tests/test_ui.py --mode fullscreen --ssh
```

默认使用最小的格式说明。还可以通过 `--skill /path/to/obsidian-markdown/SKILL.md` 将本机已有的官方文件复制到临时目录进行验证。测试覆盖回答、对话和总结默认等待目录确认，空库或有匹配时取消保存，显式 `--auto` 手动输入目录，`--to` 直接写入带空格的目录，以及总结被截断的情况。还会检查模型请求、后续对话和 SSH 工作目录，确认归档目录名和其他笔记名没有进入模型请求。模型固定返回测试文本，无法评价真实模型总结质量。

## 单元测试与类型检查

使用 Node.js 24。在临时目录安装测试依赖，测试完成后自动清理。

```bash
(
  set -eu
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  mkdir "$tmp/tests"
  cp pi-obsidian/index.ts pi-obsidian/recommendation.mjs pi-obsidian/recommendation.d.mts "$tmp/"
  cp pi-obsidian/tests/obsidian.test.mjs pi-obsidian/tests/recommendation.test.mjs pi-obsidian/tests/recommendation-benchmark.mjs "$tmp/tests/"
  cd "$tmp"
  echo '{"type":"module","private":true}' > package.json
  npm install --ignore-scripts --no-audit --no-fund --no-save \
    @earendil-works/pi-coding-agent@1.10.0 typescript@5.9.3 @types/node@24.10.1
  node_modules/.bin/tsc --noEmit --module NodeNext --target ES2023 --strict --skipLibCheck index.ts
  node --test tests/obsidian.test.mjs tests/recommendation.test.mjs
  node tests/recommendation-benchmark.mjs
)
```

覆盖分支过滤、上下文编辑、目录推荐排序、KV Cache/KVCache 与 CUDA Graph/CudaGraph 归一化、N-gram 模糊匹配、标题/正文权重、笔记正文不读取、扫描边界、无匹配时的选择、手动输入、路径边界、符号链接、同名文件保护、独立模型请求、模型报错和过期结果丢弃。基准脚本使用合成目录报告四种策略的 Top-1、Top-5 和扫描耗时。
