"""Run Pi Recall against a temporary session and a real Pi terminal. No model needed."""
import argparse
import json
import os
from pathlib import Path
import shutil
import tempfile
import sys
import uuid

import pexpect

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT.parent / "tests"))
from terminal import wait_for_redraw


def fixture(home):
    date = "2026-12-18T01:01:01.000Z"
    entries = [dict(type="session", version=3, id=str(uuid.uuid4()), timestamp=date, cwd=str(home))]

    def add(role, content, **fields):
        parent = entries[-1]["id"] if len(entries) > 1 else None
        msg = dict(role=role, content=content, timestamp=1797555661000, **fields)
        entries.append(dict(type="message", id=f"{len(entries):08d}", parentId=parent,
                            timestamp=date, message=msg))

    def blocks(text):
        return [dict(type="text", text=text)]

    add("user", "早期 检查 GDN 数值跳变")
    rows = "\n".join(f"测试行 {i}" for i in range(120))
    cost = dict(input=0, output=0, cacheRead=0, cacheWrite=0, total=0)
    usage = dict(input=8, output=1, cacheRead=0, cacheWrite=0, totalTokens=9, cost=cost)
    add("assistant", blocks("GDN 混合并发\n" + rows + "\nLAST_ROW_120"),
        api="openai-completions", provider="openai", model="gpt-4o-mini", usage=usage, stopReason="stop")
    add("toolResult", blocks("LOG123"), toolCallId="ex", toolName="bash", isError=False)
    add("user", blocks("整理实验"))
    session = home / "demo.jsonl"
    session.write_text("".join(json.dumps(e, ensure_ascii=False) + "\n" for e in entries), encoding="utf-8")
    return session


def run(home, mode, pi, *, checkpoint=print):
    session = fixture(home)
    agent = home / "agent"
    agent.mkdir()
    env = dict(HOME=str(home), PATH=os.environ["PATH"], TERM="xterm-256color",
               LANG="C.UTF-8", LC_ALL="C.UTF-8", PI_OFFLINE="1", PI_SKIP_VERSION_CHECK="1")
    args = ["--agent-dir", str(agent), "--offline", "--no-approve", "--no-extensions", "--no-tools",
            "--no-mcp", "--no-skills", "--no-context-files", "--session", str(session),
            "--tui-mode", mode, "-e", str(ROOT / "index.ts")]
    p = pexpect.spawn(pi, args, env=env, cwd=str(home), encoding="utf-8", codec_errors="replace",
                      dimensions=(24, 96), timeout=12)

    def check(text):
        p.expect_exact(text)
        print("OK", text, flush=True)
        wait_for_redraw(p, .2)

    def enter(command):
        p.send(command)
        wait_for_redraw(p, .25)
        p.send("\r")

    def close_overlay(key="q"):
        p.send(key)
        wait_for_redraw(p, .4)

    try:
        check("整理实验")
        enter("/recall gdn")
        check("1/2")
        check("混合并发")
        p.send("m")
        check("排版")
        p.send("m")
        check("原文")
        p.send("\x1b[6~")
        check("测试行 25")
        p.send("G")
        check("LAST_ROW_120")
        p.send("\x1b[D")
        check("早期")
        p.setwinsize(15, 56)
        check("早期")
        check("Esc")
        p.send("\x1b[C")
        check("混合并发")
        close_overlay()
        checkpoint("navigation")
        enter("/recall 数值跳变")
        check("1/1")
        check("Enter")
        p.send("\r")
        check("混合并发")
        p.send("\x1b")
        check("搜索提问")
        p.send("\x15")
        check("整理实验")
        p.send("整理")
        check("1/1")
        p.send("\r")
        check("暂无完整回答")
        close_overlay()
        enter("/recall")
        check("Tab")
        p.send("\t")
        check("搜索提问")
        p.send("跳变")
        check("1/1")
        p.send("\r")
        check("混合并发")
        p.send("\x1b")
        check("搜索提问")
        p.send("\x1b")
        check("回看")
        close_overlay("\x1b")
        checkpoint("questions")
        enter("/recall LOG123")
        check("没有匹配")
        enter("/recall --tools LOG123")
        check("1/1")
        check("LOG123")
        close_overlay()
        enter("/quit")
        p.expect(pexpect.EOF)
        p.close()
        assert p.exitstatus == 0
        print("PASS", mode)
    finally:
        p.close(force=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["regular", "fullscreen"], default="fullscreen", nargs="?")
    args = parser.parse_args()
    exe = shutil.which("pi")
    if not exe:
        parser.error("Install Pi and put pi on PATH")
    with tempfile.TemporaryDirectory(prefix="pi-recall-") as directory:
        run(Path(directory).resolve(), args.mode, str(Path(exe).absolute()))
