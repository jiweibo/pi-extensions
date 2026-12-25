"""Run the same pexpect scenarios inside a private, real tmux pane."""
import os
from pathlib import Path
import shlex
import subprocess
import time

import pexpect


def wait_for_redraw(child, limit):
    """Drain a redraw without consuming matches needed by the next assertion."""
    deadline = time.monotonic() + limit
    while (remaining := deadline - time.monotonic()) > 0:
        size = len(child.buffer)
        # TIMEOUT preserves even partial matches. Return on one quiet interval;
        # a continuous spinner must not extend the original pacing budget.
        child.expect(pexpect.TIMEOUT, timeout=min(.08, remaining))
        if len(child.buffer) == size:
            break


class Pane(pexpect.spawn):
    def __init__(self, binary, args, *, env, cwd, dimensions, **options):
        self.work = Path(cwd).parent
        self.socket = self.work/"mux"
        self.mux_env = dict(env, SHELL="/bin/sh")
        rows, cols = dimensions
        fifo = self.work/"output"
        gate = self.work/"start"
        os.mkfifo(fifo, 0o600)
        try:
            # Multi-argument new-session avoids a login shell. Hold the first
            # frame until pipe-pane can capture the original styled byte stream.
            self.tmux("-f", "/dev/null", "new-session", "-d", "-x", str(cols), "-y", str(rows),
                      "-c", cwd, "/bin/sh", "-c",
                      'while [ ! -e "$1" ]; do sleep .05; done; out=$1.code; shift; "$@"; echo $? > "$out"',
                      "pi-test", str(gate), binary, *args)
            self.tmux("set-option", "status", "off")
            self.tmux("pipe-pane", "-O", "exec /bin/cat > " + shlex.quote(str(fifo)))
            super().__init__("/bin/cat", [str(fifo)], env=env, cwd=cwd, **options)
            gate.touch()
        except BaseException:
            self.tmux("kill-server", check=False)
            raise

    def tmux(self, *args, check=True):
        return subprocess.run(["tmux", "-S", str(self.socket), *args], cwd=self.work,
                              env=self.mux_env, capture_output=True, text=True,
                              timeout=6, check=check).stdout

    def send(self, text):
        self.tmux("send-keys", "-H", *(f"{b:02x}" for b in text.encode("utf-8")))
        return len(text)

    def setwinsize(self, rows, cols):
        self.tmux("resize-window", "-x", str(cols), "-y", str(rows))

    def visible(self, text):
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            if text in self.tmux("capture-pane", "-p"):
                return
            time.sleep(.1)
        raise AssertionError(f"not visible in tmux: {text}")

    def close(self, force=False):
        if self.closed:
            return
        try:
            if not force:
                code = (self.work/"start.code").read_text().strip()
                assert code == "0", f"tmux pane exit: {code!r}"
        finally:
            self.tmux("kill-server", check=False)
            super().close(force=True)
            for name in ["start", "start.code", "output"]:
                (self.work/name).unlink(missing_ok=True)
