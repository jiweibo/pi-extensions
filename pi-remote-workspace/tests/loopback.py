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
    ("read", {"path": "gdn.txt"}),
    ("read", {"path": "gdn.txt"}),
    ("bash", {"command": "./ninja"}),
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
    (a/"gdn.txt").write_text("SYNTHETIC_GDN_V1" + " data" * 150)
    (a/"ninja").write_text("""#!/bin/bash
for i in {1..300}; do
  echo "Compiling fixture file number $i"
  if [[ $i = 150 ]]; then echo "HIDDEN_RAW_MIDDLE"; echo "warning: TEST_METRIC 13.5 ms"; fi
done
""")
    (a/"ninja").chmod(0o700)

    def git(*args):
        return subprocess.check_output(["git", "-c", "user.name=Local", "-c", "user.email=local@example.invalid",
                                        "-c", "commit.gpgsign=false", *args], cwd=a, text=True,
                                       env={"HOME": str(home), "PATH": os.environ["PATH"],
                                            "GIT_CONFIG_NOSYSTEM": "1"}).strip()

    git("init", "-q", "-b", "main")
    git("add", "gdn.txt")
    git("commit", "-qm", "test v1")
    first = git("rev-parse", "HEAD")
    (b/"AGENTS.md").write_text("REMOTE_B_CONTEXT")
    (d/"conda.sh").write_text('conda() { [[ "$1" == activate ]] && export CONDA_DEFAULT_ENV="$2"; }\n')
    config = {"defaultProject": "mma", "multiplex": "--mux" in sys.argv or "--fallback" in sys.argv, "sshConfig": str(d/"config"),
              "projects": {"mma": {"host": "loopA", "root": str(a)}, "vllm": {"host": "loopB", "root": str(b),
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
    (agent/"settings.json").write_text(json.dumps({"compaction": {"keepRecentTokens": 10}}))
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
        p.send("@gd")
        expect("gdn.txt")
        p.send("\x1b")
        time.sleep(.3)
        p.send("\x15")
        time.sleep(.3)
        send("/pin PIN_A_ONLY")
        expect("Pinned")
        send("/memory experiment LOCAL_RECORD_ONLY GDN")
        expect("Saved")
        send("first A context")
        expect("SYNTHETIC_REPLY_8")
        assert (a/"pi-generated.txt").read_text() == "changed\n"
        assert {t["function"]["name"] for t in SEEN[0]["tools"]} == {"read", "edit", "write", "bash"}
        assert "REMOTE_A_CONTEXT" in str(SEEN[0]["messages"])
        for request in SEEN[3:5]:
            assert request["messages"][-1]["content"] == "changed\n"
        assert "PIN_A_ONLY" in str(SEEN[0]) and first in str(SEEN[0])
        assert str(SEEN[6]["messages"]).count("SYNTHETIC_GDN_V1") == 1
        assert "[piw duplicate" in str(SEEN[6])
        assert "HIDDEN_RAW_MIDDLE" not in str(SEEN[7]) and "TEST_METRIC" in str(SEEN[7])
        assert "[piw build" in str(SEEN[7])
        send("/ctx stats")
        expect("Context estimate")
        send("/ctx logs")
        p.expect(r"build · /ctx raw ([0-9a-f]{8})")
        log_id = p.match.group(1)
        send("/ctx raw " + log_id)
        expect("Raw · " + log_id)
        p.send("G")
        expect("Compiling fixture file number 300")
        p.send("q")
        time.sleep(.5)
        send("/ws vllm")
        expect("Remote Workspace")
        send('!echo "$CONDA_DEFAULT_ENV"')
        expect("cuda-qa")
        send("new B context")
        expect("SYNTHETIC_REPLY_9")
        assert "REMOTE_B_CONTEXT" in str(SEEN[-1]["messages"]) and "first A context" not in str(SEEN[-1]["messages"])
        assert "PIN_A_ONLY" not in str(SEEN[-1])
        send("/memory search GDN")
        expect("0 matches")
        (a/"gdn.txt").write_text("SYNTHETIC_GDN_V2")
        git("commit", "-qam", "test v2")
        second = git("rev-parse", "HEAD")
        send("/ws mma")
        expect("SSH mma · loopA")
        send("second A context with a few extra words for the checkpoint")
        expect("SYNTHETIC_REPLY_10")
        assert "first A context" in str(SEEN[-1]["messages"]) and "new B context" not in str(SEEN[-1]["messages"])
        assert second in str(SEEN[-1]) and "PIN_A_ONLY" in str(SEEN[-1])
        assert "SYNTHETIC_GDN_V1" not in str(SEEN[-1]) and "[piw stale" in str(SEEN[-1])
        send("/memory search gdn")
        expect("1 matches")
        send("/ctx compact")
        expect("Checkpoint saved")
        assert "PIW_CHECKPOINT_V1" in str(SEEN[-1]) and second in str(SEEN[-1])
        assert "TEST_METRIC 13.5 ms" in str(SEEN[-1]) and "HIDDEN_RAW_MIDDLE" not in str(SEEN[-1])
        assert "SYNTHETIC_GDN_V1" not in str(SEEN[-1])
        checkpoint = "SYNTHETIC_REPLY_" + str(len(SEEN))
        send("/job submit sleep 3 && echo JOB_FINISHED")
        p.expect(r"([0-9a-f]{16}) running")
        job = p.match.group(1)
        requests_before_exit = len(SEEN)
        send("/exit extra")
        expect("用法 /exit")
        send("/exit")
        p.expect(pexpect.EOF)
        p.close()
        assert p.exitstatus == 0 and len(SEEN) == requests_before_exit
        print("OK /exit without a model request", flush=True)
        time.sleep(3.5)
        p = start(False)
        expect(job + " done 0")
        send("/job log " + job)
        expect("JOB_FINISHED")
        send("/ctx raw " + log_id)
        expect("Raw · " + log_id)
        p.send("G")
        expect("Compiling fixture file number 300")
        p.send("q")
        time.sleep(.5)
        send("check after resume")
        expect("SYNTHETIC_REPLY_" + str(int(checkpoint.rsplit("_", 1)[1]) + 1))
        assert checkpoint in str(SEEN[-1]) and "PIN_A_ONLY" in str(SEEN[-1])
        assert "first A context" not in str(SEEN[-1]) and "LOCAL_RECORD_ONLY" not in str(SEEN)
        sessions = list((home/".pi/rw").glob("mma-*/sessions/*.jsonl"))
        assert len(sessions) == 1 and "HIDDEN_RAW_MIDDLE" in sessions[0].read_text()
        assert '"type":"compaction"' in sessions[0].read_text()
        print("OK request payloads, recorded raw output, checkpoint and resumed pins", flush=True)
        send("/quit")
        p.expect(pexpect.EOF)
        print("PASS", mode)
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
