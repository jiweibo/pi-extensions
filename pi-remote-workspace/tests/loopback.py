"""Optional Linux integration check. Temporary sshd (loopback only) + mock model + actual Pi CLI."""
import contextlib
import pwd
import http.server
import json
import os
from pathlib import Path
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


class Mock(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        SEEN.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        i = len(SEEN)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        if i <= len(CALLS):
            name, args = CALLS[i-1]
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "type": "function",
                     "id": "call_" + str(i), "function": {"name": name, "arguments": json.dumps(args)}}]}
        else:
            delta = {"role": "assistant", "content": "SYNTHETIC_REPLY_" + str(i)}
        for part, end in [(delta, None), ({}, "tool_calls" if i <= len(CALLS) else "stop")]:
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


def run(d, mode, port):
    home, a, b = d/"local", d/"remote A", d/"remote B"
    for folder in [home, a, b, d/"remote-home"]:
        folder.mkdir()
    (a/"AGENTS.md").write_text("REMOTE_A_CONTEXT")
    (a/"demo.txt").write_text("only on A")
    (b/"AGENTS.md").write_text("REMOTE_B_CONTEXT")
    (d/"conda.sh").write_text('conda() { [[ "$1" == activate ]] && export CONDA_DEFAULT_ENV="$2"; }\n')
    config = {"defaultProject": "api", "multiplex": "--mux" in sys.argv or "--fallback" in sys.argv, "sshConfig": str(d/"config"),
              "projects": {"api": {"host": "loopA", "root": str(a)}, "web": {"host": "loopB", "root": str(b),
                           "conda": {"script": str(d/"conda.sh"), "env": "cuda-qa"}}}}
    env = dict(HOME=str(home), LANG="C.UTF-8", TERM="xterm-256color", PI_OFFLINE="1",
               PATH=str(HERE/"node_modules/.bin") + ":" + os.environ["PATH"], NO_PROXY="127.0.0.1")
    subprocess.run(["sh", "install.sh"], check=True, env=env, cwd=HERE)
    target = home/".config/pi-remote/workspaces.json"
    target.write_text(json.dumps(config))
    subprocess.run(["sh", "install.sh"], check=True, env=env, cwd=HERE)
    assert json.loads(target.read_text()) == config
    agent = home/".pi/agent"
    agent.mkdir(parents=True, exist_ok=True)
    (agent/"models.json").write_text(json.dumps({"providers": {"mock": {
        "baseUrl": f"http://127.0.0.1:{port}/v1", "api": "openai-completions", "apiKey": "test-only",
        "models": [{"id": "test"}]}}}))
    launch = str(home/".local/bin/piw")

    if config["multiplex"]:
        probe = subprocess.run([launch, "--doctor"], text=True, capture_output=True, env=env, timeout=40)
        expected = "disabled" if "--fallback" in sys.argv else "active"
        assert probe.returncode == 0 and "OpenSSH master: " + expected in probe.stdout, probe.stderr + probe.stdout
        print("Master check", expected, flush=True)

    def start(fresh):
        args = ["--offline", "--model", "mock/test", "--tui-mode", mode]
        if fresh:
            args.append("--new")
        return pexpect.spawn(launch, args, encoding="utf-8", codec_errors="replace",
                             dimensions=(32, 140), timeout=16, env=env)

    def send(s):
        p.send(s)
        time.sleep(.25)
        p.send("\r")

    def expect(s):
        p.expect_exact(s)
        print("OK", s, flush=True)
        time.sleep(.5)

    p = start(True)
    try:
        expect("Remote Workspace")
        p.send("@dem")
        expect("demo.txt")
        p.send("\x1b")
        time.sleep(.3)
        p.send("\x15")
        time.sleep(.3)
        send("first A context")
        expect("SYNTHETIC_REPLY_5")
        assert (a/"pi-generated.txt").read_text() == "changed\n"
        assert not (b/"pi-generated.txt").exists()
        assert {t["function"]["name"] for t in SEEN[0]["tools"]} == {"read", "edit", "write", "bash"}
        assert "REMOTE_A_CONTEXT" in str(SEEN[0]["messages"])
        for request in SEEN[3:5]:
            assert request["messages"][-1]["content"] == "changed\n"

        send("/ws web")
        expect("SSH web · loopB")
        send('!echo "$CONDA_DEFAULT_ENV" && pwd')
        expect("cuda-qa")
        expect(str(b))
        send("first B context")
        expect("SYNTHETIC_REPLY_6")
        payload = str(SEEN[-1]["messages"])
        assert "REMOTE_B_CONTEXT" in payload and "first B context" in payload
        assert "first A context" not in payload and "REMOTE_A_CONTEXT" not in payload
        assert "pi-generated.txt" not in payload

        (a/"AGENTS.md").write_text("UPDATED_RULE_A")
        send("/ws api")
        expect("SSH api · loopA")
        send("second A context")
        expect("SYNTHETIC_REPLY_7")
        payload = str(SEEN[-1]["messages"])
        assert "first A context" in payload and "pi-generated.txt" in payload
        assert "UPDATED_RULE_A" in payload and "first B context" not in payload
        assert "REMOTE_B_CONTEXT" not in payload and "cuda-qa" not in payload

        send("/ws web")
        expect("SSH web · loopB")
        send("second B context")
        expect("SYNTHETIC_REPLY_8")
        payload = str(SEEN[-1]["messages"])
        assert "first B context" in payload and "REMOTE_B_CONTEXT" in payload
        assert "second A context" not in payload and "UPDATED_RULE_A" not in payload
        send("/exit")
        p.expect(pexpect.EOF)
        p.close()
        assert p.exitstatus == 0 and len(SEEN) == 8

        p = start(False)
        expect("SSH api · loopA")
        send("resume default workspace")
        expect("SYNTHETIC_REPLY_9")
        payload = str(SEEN[-1]["messages"])
        assert "second A context" in payload and "second B context" not in payload
        send("/quit")
        p.expect(pexpect.EOF)
        p.close()
        state = home/".pi/rw"
        assert not list(state.glob("launch-*"))
        assert len(list(state.glob("*/sessions/*.jsonl"))) == 2

        p = start(True)
        expect("SSH api · loopA")
        send("fresh A context")
        expect("SYNTHETIC_REPLY_10")
        payload = str(SEEN[-1]["messages"])
        assert "UPDATED_RULE_A" in payload and "fresh A context" in payload
        assert "second A context" not in payload and "first B context" not in payload
        send("/quit")
        p.expect(pexpect.EOF)
        print("PASS", mode, "A -> B -> A -> B, resume, --new")
    finally:
        p.close(force=True)
        if config["multiplex"]:
            for f in (home/".pi/rw/cm").glob("*"):
                subprocess.run(["ssh", "-S", str(f), "-O", "exit", "-F", str(d/"config"), "loopA"], timeout=3)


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
