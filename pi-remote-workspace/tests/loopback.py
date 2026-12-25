"""Optional Linux integration check. Temporary sshd (loopback only) + mock model + actual Pi CLI."""
import contextlib
import http.server
import json
import os
from pathlib import Path
import pwd
import re
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time

import pexpect

HERE = Path(__file__).resolve().parents[1]
SEEN = []
CALLS = [
    ("write", {"path": "pi-generated.txt", "content": "origin\n"}),
    ("edit", {"path": "pi-generated.txt", "edits": [{"oldText": "origin", "newText": "changed"}]}),
    ("read", {"path": "pi-generated.txt"}),
    ("bash", {"command": "cat pi-generated.txt"}),
]


EXTRA_CALLS = {
    16: ("bash", {"command": "exec bash interrupt.sh model"}),
    17: ("local_skill_read", {"skill": "fixture-docs"}),
    18: ("local_exec", {"skill": "fixture-docs", "command": "fixture-cli", "args": ["show", "42"]}),
}


class Mock(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        SEEN.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        i = len(SEEN)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        if 2 <= i <= len(CALLS) + 1 or i in EXTRA_CALLS:
            name, args = EXTRA_CALLS[i] if i in EXTRA_CALLS else CALLS[i-2]
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "type": "function",
                     "id": "call_" + str(i), "function": {"name": name, "arguments": json.dumps(args)}}]}
        else:
            delta = {"role": "assistant", "content": "SYNTHETIC_REPLY_" + str(i)}
        for part, end in [(delta, None), ({}, "tool_calls" if "tool_calls" in delta else "stop")]:
            chunk = {"id": "test" + str(i), "object": "chat.completion.chunk", "created": int(time.time()),
                     "model": "test", "choices": [{"index": 0, "delta": part, "finish_reason": end}]}
            self.wfile.write(b"data: " + json.dumps(chunk).encode() + b"\n\n")
        self.wfile.write(b"data: [DONE]\n\n")


@contextlib.contextmanager
def sshd(d):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    for key in ["host", "client"]:
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(d/key)], check=True)
    (d/"sshd_config").write_text(f"""HostKey {d}/host
AuthorizedKeysFile {d}/client.pub
PidFile {d}/sshd.pid
ListenAddress 127.0.0.1
Port {port}
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
DisableForwarding yes
SetEnv HOME={d}/remote-home
""")
    (d/"known").write_text(f"[127.0.0.1]:{port} " + (d/"host.pub").read_text())
    (d/"config").write_text(f"""Host loopA loopB
 HostName 127.0.0.1
 Port {port}
 User {pwd.getpwuid(os.getuid()).pw_name}
 IdentitiesOnly yes
 IdentityAgent none
 IdentityFile {d}/client
 UserKnownHostsFile {d}/known
 GlobalKnownHostsFile /dev/null
""")
    exe = shutil.which("sshd") or "/usr/sbin/sshd"
    srv = subprocess.Popen([exe, "-D", "-e", "-f", str(d/"sshd_config")], stderr=subprocess.DEVNULL)
    try:
        time.sleep(.4)
        assert srv.poll() is None, "sshd failed to start"
        yield
    finally:
        srv.terminate()
        srv.wait(timeout=5)


def run(d, mode, port, *, spawn=pexpect.spawn, checkpoint=print):
    home, local, a, b = d/"home", d/"local", d/"remote A", d/"remote B"
    agent = home/".pi/agent"
    for folder in [home, local, a, b, d/"remote-home", d/"bin"]:
        folder.mkdir()
    (local/"AGENTS.md").write_text("RULE_LOCAL")
    (a/"AGENTS.md").write_text("RULE_REMOTE_A")
    if not (a/"agents.md").exists():  # Case-sensitive volumes only.
        (a/"agents.md").write_text("RULE_SHADOWED")
    (a/"MEMORY.md").write_text("NOTES_A_ORIGINAL")
    (a/".pi/memory").mkdir(parents=True)
    (a/".pi/memory/detail.md").write_text("DETAIL_ON_DEMAND")
    (a/"demo.txt").write_text("on A")
    (b/"agents.md").write_text("RULE_REMOTE_B")
    rules_b = "AGENTS.md" if (b/"AGENTS.md").exists() else "agents.md"
    (b/"MEMORY.md").write_text("NOTES_B_ORIGINAL")
    (b/"interrupt.sh").write_text("""\
trap 'echo TERM > "$1.term"; exit 0' TERM
echo $$ > "$1.leader"
bash -c 'trap "" TERM; echo $$ > "$1.child"; echo READY_"$1"; exec sleep 15' bash "$1" &
wait
""")

    # OpenSSH normally gets a user's home from passwd, even when HOME is set.
    # Route the real client through the fixture config without touching ~/.ssh.
    ssh = d/"bin/ssh"
    ssh.write_text("#!/bin/sh\nexec " + shlex.quote(shutil.which("ssh")) +
                   " -F " + shlex.quote(str(d/"config")) + ' "$@"\n')
    ssh.chmod(0o700)
    pi_bin = os.environ.get("PI_TEST_BIN", str(HERE/"node_modules/.bin"))
    env = dict(HOME=str(home), TERM="xterm-256color", LANG="en_US.UTF-8", PI_OFFLINE="1", TMPDIR=str(d),
               PATH=os.pathsep.join([str(d/"bin"), pi_bin, os.environ["PATH"]]),
               NO_PROXY="127.0.0.1")
    subprocess.run(["sh", "install.sh"], cwd=HERE.parent, env=env, check=True)
    config = {"a": {"host": "loopA", "root": str(a)}, "b": {"host": "loopB", "root": str(b)}}
    target = agent/"workspaces.json"
    target.write_text(json.dumps(config))
    theme = "dark" if mode == "regular" else "light"
    (agent/"settings.json").write_text(json.dumps({"theme": theme}))
    (agent/"models.json").write_text(json.dumps({"providers": {"mock": {
        "baseUrl": f"http://127.0.0.1:{port}/v1", "api": "openai-completions", "apiKey": "test-only",
        "models": [{"id": "test"}]}}}))
    # Observe the real extension lifecycle without adding a status to ordinary local Pi sessions.
    (agent/"extensions/observer.ts").write_text("""
export default function(pi) {
  pi.on("session_start", (_, ctx) => {
    if (!ctx.sessionManager.getEntries().some(e => e.customType === "pi-remote-workspace"))
      ctx.ui.setStatus("observer", "TEST_LOCAL_SESSION");
  });
}
""")

    def start(*args):
        return spawn("pi", ["--offline", "--model", "mock/test", "--tui-mode", mode,
                                   *args], env=env, cwd=str(local),
                             encoding="utf-8", codec_errors="replace", timeout=18, dimensions=(36, 140))

    def settle(seconds):
        # Keep draining the small macOS PTY while Pi redraws. TIMEOUT retains
        # the unmatched bytes for the next assertion, including split frames.
        p.expect(pexpect.TIMEOUT, timeout=seconds)

    def send(text):
        p.send(text)
        settle(.25)
        p.send("\r")

    def expect(text):
        p.expect_exact(text)
        previous = p.before
        print("OK", text, flush=True)
        settle(.45)
        return previous

    def expect_workspace(name, narrow=False, timeout=18):
        # Match the styled footer, not a notification or an echoed command.
        sgr = r"(?:\x1b\[[0-9;]*m)+"
        host = config[name]["host"]
        root = config[name]["root"]
        path = re.escape(":" + root) if not narrow else r":/[^ \x1b]*" + sgr + r"\.\.\."
        p.expect(r"\x1b\[1m\x1b\[38;[0-9;]+mSSH " + name + sgr + " · " + sgr + host + sgr + path, timeout=timeout)
        if hasattr(p, "visible"):
            p.visible(f"SSH {name} · {host}")
        print("OK", theme, "SSH", name, host, "24 cols" if narrow else "140 cols", flush=True)
        settle(.45)

    def verify(*included, absent):
        messages = str(SEEN[-1]["messages"])
        for value in included:
            assert value in messages, value
        for value in absent:
            assert value not in messages, value

    def interrupt(source, text):
        send(text)
        expect("READY_" + source)
        leader, child = [int((b/f"{source}.{kind}").read_text()) for kind in ("leader", "child")]
        assert os.getpgid(leader) == os.getpgid(child) == leader
        p.send("\x1b")
        # A reparented zombie is dead and cannot hold a GPU context.
        def running(pid):
            proc = subprocess.run(["ps", "-p", str(pid), "-o", "stat="],
                                  capture_output=True, text=True, timeout=2)
            if proc.returncode == 1 and not proc.stderr and not proc.stdout.strip():
                return False
            assert proc.returncode == 0 and proc.stdout.strip(), "cannot determine PID state"
            return not proc.stdout.strip().startswith("Z")
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and (running(leader) or running(child)):
            settle(.05)
        assert not running(leader) and not running(child), f"{source}: live process after Esc"
        assert (b/f"{source}.term").read_text().strip() == "TERM"
        settle(.4)
        send(f'!echo AFTER_{source}_$(basename "$PWD")')
        previous = expect(f"AFTER_{source}_remote B")
        assert "SSH unavailable" not in previous
        checkpoint("esc-" + source)

    # A broken file must be visible on local startup and on /ws. Re-read the
    # repaired file on the next switch without making the user restart Pi.
    target.write_text(json.dumps({**config, "a": {**config["a"], "root": "relative"}}))
    p = start()
    try:
        expect("a.root 应为远端绝对路径")
        expect("TEST_LOCAL_SESSION")
        target.write_text('{\n  "a": {"host": "loopA",}\n}')
        send("/ws a")
        expect("JSON 第 2 行")
        expect("请删除最后一项后的逗号")
        target.write_text(json.dumps(config))
        send("remember LOCAL")
        expect("SYNTHETIC_REPLY_1")
        verify("RULE_LOCAL", absent=["RULE_REMOTE_A", "RULE_REMOTE_B"])
        send("/ws a")
        expect_workspace("a")
        p.setwinsize(36, 24)
        expect_workspace("a", narrow=True)
        p.setwinsize(36, 140)
        expect_workspace("a")
        p.send("@dem")
        expect("demo.txt")
        p.send("\x1b")
        settle(.35)
        p.send("\x15")
        settle(.35)
        send("remember PROJECT_A")
        expect("SYNTHETIC_REPLY_6")
        verify("RULE_REMOTE_A", "NOTES_A_ORIGINAL", "remember PROJECT_A", str(a),
               absent=["RULE_SHADOWED", "DETAIL_ON_DEMAND", "RULE_LOCAL", "remember LOCAL", "NOTES_B_ORIGINAL"])
        assert (a/"pi-generated.txt").read_text() == "changed\n"
        assert not (local/"pi-generated.txt").exists() and not (b/"pi-generated.txt").exists()
        assert {t["function"]["name"] for t in SEEN[1]["tools"]} == {"read", "edit", "write", "bash"}
        for request in SEEN[4:6]:
            assert request["messages"][-1]["content"] == "changed\n"

        send("/ws b")
        expect_workspace("b")
        send('!echo WORKER_PWD="$PWD"')
        expect("WORKER_PWD=" + str(b))
        send("remember PROJECT_B")
        expect("SYNTHETIC_REPLY_7")
        verify("RULE_REMOTE_B", rules_b, "NOTES_B_ORIGINAL", "remember PROJECT_B",
               absent=["RULE_LOCAL", "remember LOCAL", "RULE_REMOTE_A", "NOTES_A_ORIGINAL",
                       "remember PROJECT_A", "pi-generated.txt"])
        (a/"AGENTS.md").write_text("NEW_RULE_A")
        (a/"MEMORY.md").write_text("NOTES_A_UPDATED")
        send("/ws a")
        expect_workspace("a")
        send("return A")
        expect("SYNTHETIC_REPLY_8")
        verify("NEW_RULE_A", "NOTES_A_UPDATED", "remember PROJECT_A", "pi-generated.txt", "return A",
               absent=["RULE_LOCAL", "remember LOCAL", "RULE_REMOTE_B", "remember PROJECT_B",
                       "NOTES_A_ORIGINAL", "NOTES_B_ORIGINAL", "DETAIL_ON_DEMAND"])
        send("/ws local")
        expect("TEST_LOCAL_SESSION")
        send("!pwd")
        expect(str(local))
        send("back home")
        expect("SYNTHETIC_REPLY_9")
        verify("remember LOCAL", "RULE_LOCAL", "back home",
               absent=["NEW_RULE_A", "RULE_REMOTE_B", "remember PROJECT_A", "remember PROJECT_B", "NOTES_"])

        checkpoint("workspace")
        send("/ws b")
        expect_workspace("b")
        send("remember again")
        expect("SYNTHETIC_REPLY_10")
        verify("remember PROJECT_B", "RULE_REMOTE_B", absent=["remember LOCAL", "remember PROJECT_A"])
        send("/exit")
        p.expect(pexpect.EOF)
        p.close()
        assert p.exitstatus == 0
        (b/"MEMORY.md").write_text("NOTES_B_RESUMED")
        p = start("-c")
        expect_workspace("b")
        send("resumed")
        expect("SYNTHETIC_REPLY_11")
        verify("remember PROJECT_B", "RULE_REMOTE_B", "NOTES_B_RESUMED", "remember again",
               absent=["remember LOCAL", "remember PROJECT_A", "NOTES_B_ORIGINAL"])

        # A new session preserves the target and current project files, never old dialogue.
        history = list((agent/"sessions").rglob("*.jsonl"))
        assert any("remember PROJECT_B" in path.read_text() for path in history)
        (b/"agents.md").write_text("FRESH_RULE_B")
        (b/"MEMORY.md").write_text("FRESH_NOTES_B")
        send("/ws --new")
        # A previous frame can still contain the same ready label.
        p.expect_exact("SSH connecting · b")
        expect_workspace("b")
        send('!echo WORKER_PWD="$PWD"')
        expect("WORKER_PWD=" + str(b))
        send("fresh chat on B")
        expect("SYNTHETIC_REPLY_12")
        verify("FRESH_RULE_B", "FRESH_NOTES_B", "fresh chat on B",
               absent=["remember PROJECT_B", "remember again", "NOTES_B_RESUMED", "RULE_REMOTE_B", "NOTES_A_UPDATED"])
        send("/ws a --new")
        expect_workspace("a")
        send("fresh chat on A")
        expect("SYNTHETIC_REPLY_13")
        verify("NEW_RULE_A", "NOTES_A_UPDATED", "fresh chat on A",
               absent=["remember PROJECT_A", "pi-generated.txt", "FRESH_NOTES_B", "fresh chat on B", "DETAIL_ON_DEMAND"])
        send("/ws b")
        expect_workspace("b")
        send("resume fresh B")
        expect("SYNTHETIC_REPLY_14")
        verify("FRESH_RULE_B", "FRESH_NOTES_B", "fresh chat on B",
               absent=["fresh chat on A", "remember PROJECT_B", "NOTES_A_UPDATED"])
        assert any("remember PROJECT_B" in path.read_text() for path in history)
        assert len(list((agent/"sessions").rglob("*.jsonl"))) == len(history) + 2

        send("/ws a --resume")
        expect("恢复工作区 · a")
        p.expect_exact("fresh chat on A")
        p.expect_exact("remember PROJECT_A")
        p.send("\r")
        expect_workspace("a")
        send('!echo PICKED_$(basename "$PWD")')
        expect("PICKED_remote A")
        send("/ws b")
        expect_workspace("b")
        checkpoint("sessions")

        # Refuse the temporary SSH server, then verify the failed switch kept B.
        (d/"known").rename(d/"disabled")
        send("!touch never-local")
        expect("Host key verification failed")
        p.expect(r"\x1b\[38;[0-9;]+mSSH unavailable · b · 主机密钥验证失败")
        print("OK live SSH failure in footer", flush=True)
        assert not (local/"never-local").exists() and not (b/"never-local").exists()
        send("/ws a")
        expect("Host key verification failed")
        send("/ws --new")
        expect("Host key verification failed")
        (d/"disabled").rename(d/"known")
        send("/ws b")
        expect_workspace("b")
        send('!echo AFTER_$(basename "$PWD")')
        # The ready footer was observed above. Fullscreen Pi only redraws
        # changed rows, so a successful command need not emit it a second time.
        previous = expect("AFTER_remote B")
        assert "SSH unavailable" not in previous
        if hasattr(p, "visible"):
            p.visible("SSH b · loopB")

        checkpoint("host-key")

        # No keystrokes or tools. Point B at a reserved, non-listening
        # loopback port, then restore its destination for the next check.
        original = (d/"config").read_text()
        with socket.socket() as offline:
            offline.bind(("127.0.0.1", 0))
            (d/"config").write_text(f"Host loopB\n Port {offline.getsockname()[1]}\n" + original)
            p.expect(r"\x1b\[38;[0-9;]+mSSH unavailable · b · 网络异常", timeout=27)
            if hasattr(p, "visible"):
                p.visible("SSH unavailable · b · 网络异常")
            (d/"config").write_text(original)
        expect_workspace("b", timeout=27)
        send('!echo RECOVERED_$(basename "$PWD")')
        expect("RECOVERED_remote B")
        checkpoint("idle-recovery")
        send("/quit")
        p.expect(pexpect.EOF)
        p.close()
        assert p.exitstatus == 0

        # The same alias must not silently rebind an old session to a new root.
        target.write_text(json.dumps({**config, "b": {**config["b"], "root": str(a)}}))
        p = start("-c")
        expect("SSH unavailable · b")
        send("!touch forbidden")
        expect("Fix the connection/config")
        settle(.4)
        assert not any((folder/"forbidden").exists() for folder in (a, b, local))
        target.write_text(json.dumps(config))
        (b/"MEMORY.md").unlink()
        send("/reload")
        expect_workspace("b")
        send("check rules after reload")
        expect("SYNTHETIC_REPLY_15")
        verify("FRESH_RULE_B", "fresh chat on B", absent=["FRESH_NOTES_B", "NOTES_B_RESUMED"])
        send('!echo RESTORED_$(basename "$PWD")')
        expect("RESTORED_remote B")
        checkpoint("reload")
        interrupt("manual", "!exec bash interrupt.sh manual")
        interrupt("model", "run the interrupt fixture")
        # Resume the same session with no trusted SSH host, then reconnect in place.
        guide = agent/"skills/fixture-docs/SKILL.md"
        guide.parent.mkdir(parents=True)
        guide.write_text("---\nname: fixture-docs\ndescription: Find synthetic docs\n---\nSYNTHETIC_GUIDE")
        cli = d/"bin/fixture-cli"
        cli.write_text('#!/bin/sh\nprintf "DOC_%s" "$2"\n')
        cli.chmod(0o700)
        routing = {"local": ["fixture-*"], "commands": [
            {"skill": "fixture-docs", "file": str(cli), "args": ["show", "{id}"], "readOnly": True}]}
        target.write_text(json.dumps({**config, "skillRouting": routing}))
        (d/"known").rename(d/"disabled")
        send("/reload")
        expect("SSH unavailable · b · Offline")
        send("!touch offline-write")
        expect("SSH offline · b")
        assert not any((folder/"offline-write").exists() for folder in (a, b, local))
        send("look up synthetic docs offline")
        expect("SYNTHETIC_REPLY_19")
        assert {t["function"]["name"] for t in SEEN[16]["tools"]} == {"local_skill_read", "local_exec"}
        assert "SYNTHETIC_GUIDE" in str(SEEN[17]["messages"][-1])
        assert "DOC_42" in str(SEEN[18]["messages"][-1])
        (d/"disabled").rename(d/"known")
        send("/ws reconnect")
        expect_workspace("b")
        send("verify hybrid recovery")
        expect("SYNTHETIC_REPLY_20")
        verify("look up synthetic docs offline", "FRESH_RULE_B", "DOC_42", absent=["RULE_LOCAL"])
        assert {t["function"]["name"] for t in SEEN[19]["tools"]} == {
            "read", "edit", "write", "bash", "local_skill_read", "local_exec"}
        checkpoint("hybrid")
        target.unlink()
        send("/reload")
        expect("SSH unavailable · b · 配置错误")
        send("/ws local")
        expect("TEST_LOCAL_SESSION")
        send("!pwd")
        expect(str(local))
        send("/quit")
        p.expect(pexpect.EOF)
        p.close()
        assert p.exitstatus == 0
        assert len(SEEN) == 20
        print("PASS", mode, "resume, --new, rules, SSH failure, changed config and Esc for ! and bash")
    finally:
        p.close(force=True)


if __name__ == "__main__":
    if os.geteuid() == 0 or sys.platform != "linux":
        sys.exit("Use an unprivileged Linux account")
    with tempfile.TemporaryDirectory(dir="/tmp") as temp, sshd(Path(temp)), \
            http.server.HTTPServer(("127.0.0.1", 0), Mock) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            run(Path(temp), "regular" if "regular" in sys.argv else "fullscreen", server.server_port)
        finally:
            server.shutdown()
