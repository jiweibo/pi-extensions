"""Install in a temporary HOME and exercise normal Pi without an API key."""
import os
from pathlib import Path
import subprocess
import tempfile
import time

import pexpect

ROOT = Path(__file__).resolve().parents[2]


def run(home, mode, command, reload_first):
    env = dict(HOME=str(home), PATH=os.environ["PATH"], TERM="xterm-256color",
               LANG="C.UTF-8", LC_ALL="C.UTF-8", PI_OFFLINE="1", PI_SKIP_VERSION_CHECK="1")
    extensions = home / ".pi/agent/extensions"
    extensions.mkdir(parents=True)
    # Verify graceful shutdown through a second extension, including on /reload.
    probe = extensions / "probe.ts"
    probe.write_text(r'''
import { appendFileSync } from "node:fs";
export default function (pi) {
  pi.on("session_start", (_, ctx) => ctx.ui.notify("EXIT_TEST_READY", "info"));
  pi.on("session_shutdown", e => appendFileSync(process.env.HOME + "/events", e.reason + "\n"));
  pi.on("before_provider_request", () => { throw Error("No model calls expected"); });
}
''', encoding="utf-8")

    def install(*names, success=True):
        p = subprocess.run(["sh", str(ROOT / "install.sh"), *names], env=env, cwd=home,
                           capture_output=True, text=True, timeout=10)
        assert (p.returncode == 0) == success, p.stdout + p.stderr

    def send(text):
        p.send(text)
        time.sleep(0.25)
        p.send("\r")

    install("../bad", success=False)
    if not reload_first:
        install("pi-exit")
        assert not (extensions / "pi-recall").exists()
    p = pexpect.spawn("pi", ["--offline", "--no-approve", "--no-mcp", "--no-context-files",
                             "--no-tools", "--no-skills", "--tui-mode", mode],
                      cwd=str(home), env=env, dimensions=(26, 105),
                      encoding="utf-8", codec_errors="replace", timeout=15)
    try:
        p.expect_exact("EXIT_TEST_READY")
        if reload_first:
            install()
            install()
            for name in ["pi-exit", "pi-recall"]:
                assert (extensions / name / "index.ts").read_bytes() == (ROOT / name / "index.ts").read_bytes()
            assert (extensions / "pi-remote-workspace/index.ts").is_file()
            send("/reload")
            p.expect_exact("Reloaded keybindings")
            send("/recall")
            p.expect_exact("没有匹配")
        send("/exit extra")
        p.expect_exact("用法 /exit")
        send(command)
        p.expect(pexpect.EOF)
        p.close()
        assert p.exitstatus == 0
        events = (home / "events").read_text().splitlines()
        assert events == (["reload", "quit"] if reload_first else ["quit"]), events
    finally:
        p.close(force=True)

    if reload_first:
        # Legacy single-file installation must not register the same extension twice.
        (extensions / "pi-recall/index.ts").rename(extensions / "pi-recall.ts")
        install()
        assert not (extensions / "pi-recall/index.ts").exists()
    target = extensions / "pi-exit/index.ts"
    target.write_text("// local changes\n")
    install("pi-exit", success=False)
    assert target.read_text() == "// local changes\n"
    print("PASS", mode, command, "reload" if reload_first else "startup", flush=True)


if __name__ == "__main__":
    for mode, command, reload_first in [("fullscreen", "/exit", False),
                                         ("regular", "/exit", True),
                                         ("regular", "/quit", False)]:
        with tempfile.TemporaryDirectory(prefix="pi-exit-") as directory:
            run(Path(directory).resolve(), mode, command, reload_first)
