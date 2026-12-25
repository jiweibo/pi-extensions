"""Real Pi + temporary Vault + simulated model. Optional isolated loopback SSH."""
import argparse
import contextlib
import http.server
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time

import pexpect

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT/"tests"))
from terminal import wait_for_redraw

GUIDE = "---\nname: obsidian-markdown\ndescription: Offline test\n---\n# Obsidian Flavored Markdown Skill\nTEST_GUIDE"
REPLIES = ["LOCAL_ANSWER", "REMOTE_ANSWER", "# Experiment\n\n> [!summary] SUMMARY_RESULT\n\n[[GDN]]",
           "CONTEXT_INTACT", "IGNORE_CANCELLED", "IGNORE_TRUNCATED"]
SEEN = []
PAUSE = threading.Event()
RELEASE = threading.Event()


class Mock(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        SEEN.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        i = len(SEEN) - 1
        if i == 4:
            PAUSE.set()
            RELEASE.wait(10)
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for delta, reason in [({"role": "assistant", "content": REPLIES[i]}, None),
                                  ({}, "length" if i == 5 else "stop")]:
                record = {"id": "test" + str(i), "object": "chat.completion.chunk", "created": int(time.time()),
                          "model": "test", "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
                self.wfile.write(b"data: " + json.dumps(record).encode() + b"\n\n")
            self.wfile.write(b"data: [DONE]\n\n")
        except (BrokenPipeError, ConnectionResetError):
            pass  # The cancelled summary closes the connection.


def run(d, port, args, *, spawn=pexpect.spawn, checkpoint=print):
    home, local, remote, vault = d/"home", d/"local", d/"remote", d/"My Vault"
    agent = home/".pi/agent"
    for folder in [home, local, remote, vault, d/"remote-home", d/"bin"]:
        folder.mkdir()
    env = dict(HOME=str(home), TERM="xterm-256color", LANG="en_US.UTF-8", PI_OFFLINE="1", TMPDIR=str(d),
               PI_TEST_VAULT=str(vault),
               PATH=os.pathsep.join([str(d/"bin"), os.environ["PATH"]]), NO_PROXY="127.0.0.1")
    names = [] if args.ssh else ["pi-obsidian"]
    for _ in range(2):
        subprocess.run(["sh", "install.sh", *names], cwd=ROOT, env=env, check=True, capture_output=True)
    assert (agent/"extensions/pi-obsidian/index.ts").read_bytes() == (ROOT/"pi-obsidian/index.ts").read_bytes()
    assert not (agent/"obsidian.json").exists()
    if args.ssh:
        ssh = d/"bin/ssh"
        ssh.write_text("#!/bin/sh\nexec " + shlex.quote(shutil.which("ssh")) +
                       " -F " + shlex.quote(str(d/"config")) + ' "$@"\n')
        ssh.chmod(0o700)
        (remote/"AGENTS.md").write_text("PRIVATE_REMOTE_RULE")
        (remote/"MEMORY.md").write_text("PRIVATE_REMOTE_MEMORY")
        (agent/"workspaces.json").write_text(json.dumps({"demo": {"host": "loopA", "root": str(remote)}}))
    obsidian = d/"bin/obsidian"
    obsidian.write_text(r"""#!/bin/sh
echo "$1" >> "$HOME/cli-calls"
case "$*" in
    "vault info=path") printf '%s\n' "$PI_TEST_VAULT" ;;
    "eval code="*)
        if [ -e "$HOME/no-eval" ]; then echo "Error: eval unavailable"; exit 1; fi
        printf '=> {"path":"%s","newFileLocation":"folder","newFileFolderPath":"Pi"}\n' "$PI_TEST_VAULT" ;;
    *) exit 2 ;;
esac
""")
    obsidian.chmod(0o700)
    env["OBSIDIAN_CLI"] = str(obsidian)
    (agent/"models.json").write_text(json.dumps({"providers": {"mock": {
        "baseUrl": f"http://127.0.0.1:{port}/v1", "api": "openai-completions",
        "apiKey": "test-only", "models": [{"id": "test"}]}}}))
    (agent/"extensions/observer.ts").write_text("""
export default function(pi) {
  pi.on("session_start", (_, ctx) => ctx.ui.setStatus("observer", "TEST_READY"));
}
""")
    p = spawn("pi", ["--offline", "--model", "mock/test", "--tui-mode", args.mode],
                      env=env, cwd=str(local), encoding="utf-8", codec_errors="replace",
                      timeout=18, dimensions=(36, 152))

    def send(text, result=None):
        p.send(text)
        wait_for_redraw(p, .2)
        p.send("\r")
        if result:
            p.expect_exact(result)
            print("OK", result, flush=True)
            wait_for_redraw(p, .35)

    def confirm_default(command, saved):
        before = set(vault.rglob("*.md"))
        send(command, "未匹配到其他目录")
        assert set(vault.rglob("*.md")) == before
        p.send("\r")
        p.expect_exact(saved)
        wait_for_redraw(p, .35)
        assert len(set(vault.rglob("*.md")) - before) == 1

    try:
        p.expect_exact("TEST_READY")
        wait_for_redraw(p, .4)
        send("/obsidian", "当前分支没有可保存")
        send("LOCAL_QUESTION", "LOCAL_ANSWER")
        send("/obsidian", "未匹配到其他目录")
        p.send("\x1b")
        p.expect(pexpect.TIMEOUT, timeout=.45)
        assert not list(vault.iterdir())
        confirm_default("/obsidian First", "已保存 Pi/local/First.md")
        assert "LOCAL_ANSWER" in (vault/"Pi/local/First.md").read_text()
        (home/"no-eval").touch()
        confirm_default("/obsidian --log Local", "已保存 Pi/local/Local.md")
        assert "LOCAL_QUESTION" in (vault/"Pi/local/Local.md").read_text()
        checkpoint("local-log")
        send("/obsidian --summary", "obsidian-markdown 并执行")
        assert len(SEEN) == 1
        guide = agent/"skills/obsidian-markdown/SKILL.md"
        guide.parent.mkdir(parents=True)
        guide.write_text(args.skill.read_text() if args.skill else GUIDE)
        send("/reload", "Reloaded keybindings")
        if args.ssh:
            send("/ws demo", "SSH demo")
        folder = vault/"Pi"/("demo" if args.ssh else "local")
        send("PROJECT_QUESTION", "REMOTE_ANSWER")
        send("!echo $(printf PRIVATE)_BASH_RESULT", "PRIVATE_BASH_RESULT")
        confirm_default("/obsidian", "已保存 Pi/")
        before = set(vault.rglob("*.md"))
        send("/obsidian --log Cancelled", "未匹配到其他目录")
        p.send("\x1b")
        p.expect(pexpect.TIMEOUT, timeout=.45)
        assert set(vault.rglob("*.md")) == before and len(SEEN) == 2
        (home/"cli-calls").write_text("")
        confirm_default("/obsidian --log Chat", "Chat.md")
        assert (home/"cli-calls").read_text().splitlines() == ["vault", "eval"]
        (home/"no-eval").unlink()
        log = (folder/"Chat.md").read_text()
        assert "PROJECT_QUESTION" in log and "REMOTE_ANSWER" in log and "PRIVATE_" not in log
        if args.ssh:
            assert "LOCAL_QUESTION" not in log and "LOCAL_ANSWER" not in log
            assert 'workspace: "demo"' in log
            assert set(remote.rglob("*.md")) == {remote/"AGENTS.md", remote/"MEMORY.md"}
            assert not list((d/"remote-home").rglob("*.md"))
            checkpoint("remote-log")
        assert len(SEEN) == 2

        (home/"cli-calls").write_text("")
        send('/obsidian --to "AI Infra/Notes" Manual', "Manual.md")
        assert (home/"cli-calls").read_text().splitlines() == ["vault"]
        manual = (vault/"AI Infra/Notes/Manual.md").read_text()
        assert "REMOTE_ANSWER" in manual and ('workspace: "' + folder.name + '"') in manual
        topics = vault/"PrivateSubjects/Serving"
        topics.mkdir(parents=True)
        (topics/"GDN_private.md").write_text("PRIVATE_NOTE")
        before = set(vault.rglob("*.md"))
        send("/obsidian GDN", "选择归档目录")
        p.expect_exact("PrivateSubjects/Serving")
        p.send("\x1b")
        p.expect(pexpect.TIMEOUT, timeout=.45)
        assert set(vault.rglob("*.md")) == before and len(SEEN) == 2
        send("/obsidian --auto GDN", "选择归档目录")
        p.expect_exact("PrivateSubjects/Serving")
        p.send("jj\r")  # One recommendation, default folder, then custom input.
        p.expect_exact("输入相对 Vault 的目录")
        send("Topics/Another Folder", "GDN.md")
        assert "REMOTE_ANSWER" in (vault/"Topics/Another Folder/GDN.md").read_text()
        assert len(SEEN) == 2
        send("/obsidian --summary", "选择归档目录")
        p.expect_exact("PrivateSubjects/Serving")
        assert not list(vault.rglob("Experiment.md"))
        p.send("\r")
        p.expect_exact("Experiment.md")
        wait_for_redraw(p, .35)
        note = (topics/"Experiment.md").read_text()
        assert "> [!summary] SUMMARY_RESULT" in note and "[[GDN]]" in note
        req = SEEN[2]
        assert not req.get("tools")
        payload = str(req["messages"])
        for expected in ["Obsidian Flavored Markdown Skill", "PROJECT_QUESTION", "REMOTE_ANSWER"]:
            assert expected in payload, expected
        for secret in ["PRIVATE_", "AI Infra", "PrivateSubjects", "GDN_private", str(vault), str(agent), str(remote)] + (["LOCAL_ANSWER"] if args.ssh else []):
            assert secret not in payload, secret

        send("!pwd", str(remote if args.ssh else local))
        send("continue developing", "CONTEXT_INTACT")
        conversation = str(SEEN[3]["messages"])
        assert "PROJECT_QUESTION" in conversation and "REMOTE_ANSWER" in conversation
        assert "SUMMARY_RESULT" not in conversation and "Obsidian Flavored Markdown Skill" not in conversation
        assert "PrivateSubjects" not in conversation and "AI Infra" not in conversation
        if args.ssh:
            assert "PRIVATE_REMOTE_RULE" in conversation
            assert set(remote.rglob("*.md")) == {remote/"AGENTS.md", remote/"MEMORY.md"}
        assert not list(local.rglob("*.md"))
        before = set(vault.rglob("*.md"))
        send("/obsidian --summary Cancel")
        deadline = time.monotonic() + 6
        while not PAUSE.is_set() and time.monotonic() < deadline:
            p.expect(pexpect.TIMEOUT, timeout=.05)
        assert PAUSE.is_set()
        p.send("\x1b")
        p.expect(pexpect.TIMEOUT, timeout=.45)
        RELEASE.set()
        p.expect(pexpect.TIMEOUT, timeout=.4)
        send("/obsidian --summary Cut", "总结失败或内容不完整")
        assert set(vault.rglob("*.md")) == before and len(SEEN) == 6
        send("/quit")
        p.expect(pexpect.EOF)
        p.close()
        assert p.exitstatus == 0
        print("PASS", args.mode, "SSH" if args.ssh else "local", "no context changes, cancellation, truncation")
    except Exception:
        print("Last Pi output", repr(p.before[-1400:]), flush=True)
        raise
    finally:
        RELEASE.set()
        p.close(force=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=["regular", "fullscreen"], default="regular")
    parser.add_argument("--ssh", action="store_true")
    parser.add_argument("--skill", type=Path, help="Local copy of the official obsidian-markdown SKILL.md for the mock")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp, contextlib.ExitStack() as stack:
        if args.ssh:
            if sys.platform != "linux" or os.geteuid() == 0:
                sys.exit("SSH tests require non-root Linux")
            sys.path.insert(0, str(ROOT/"pi-remote-workspace/tests"))
            from loopback import sshd
            stack.enter_context(sshd(Path(tmp)))
        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Mock) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                run(Path(tmp), server.server_port, args)
            finally:
                server.shutdown()
