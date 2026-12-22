"""Internal entry point. Each case has a separate process and temporary root."""
import argparse
import http.server
from pathlib import Path
import select
import subprocess
import sys
import threading

import pexpect
from terminal import Pane

HERE = Path(__file__).resolve().parent


def run(suite, terminal, folder):
    sys.path.insert(0, str(HERE.parent / f"pi-{suite}" / "tests"))
    if suite == "obsidian":
        import test_ui as case
    else:
        import loopback as case
    mode = "fullscreen" if terminal != "pty" else "regular"
    spawn = Pane if terminal == "tmux" else pexpect.spawn

    def checkpoint(name):
        print("CHECK", name, flush=True)

    with subprocess.Popen([sys.executable, "-I", str(HERE/"loopback_ssh.py"), str(folder)],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as ssh:
        try:
            if not select.select([ssh.stdout], [], [], 10)[0] or ssh.stdout.readline() != b"READY\n":
                raise RuntimeError("SSH fixture did not start")
            with http.server.ThreadingHTTPServer(("127.0.0.1", 0), case.Mock) as server:
                threading.Thread(target=server.serve_forever, daemon=True).start()
                try:
                    if suite == "obsidian":
                        args = argparse.Namespace(mode=mode, skill=None, ssh=True)
                        case.run(folder, server.server_port, args, spawn=spawn, checkpoint=checkpoint)
                    else:
                        case.run(folder, mode, server.server_port, spawn=spawn, checkpoint=checkpoint)
                finally:
                    server.shutdown()
        finally:
            ssh.stdin.close()
            try:
                ssh.wait(5)
            except subprocess.TimeoutExpired:
                ssh.kill()
                raise
        assert ssh.returncode == 0


if __name__ == "__main__":
    if not __debug__:
        sys.exit("Assertions must be enabled")
    run(sys.argv[1], sys.argv[2], Path.cwd())
    print("SCENARIO_DONE", flush=True)
