"""One request, one SSH process. Sent over SSH without installing anything on the server."""
import base64
import hashlib
import json
import os
import select
import signal
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

MAX_FILE = 16 * 1024 * 1024
MAX_RULES = 64 * 1024
MAX_MEMORY = 16 * 1024


def inside(root, name):
    path = (root / name).resolve()
    if path != root and root not in path.parents:
        raise ValueError("Outside workspace")
    return path


def read_file(path, limit):
    if not path.is_file():
        raise ValueError("Not a regular file: " + str(path))
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError("File too large (limit %d bytes)" % limit)
    return data


def project_context(root):
    result = {"agents": None, "memory": None}
    for name in ("AGENTS.md", "agents.md"):
        path = inside(root, name)
        if path.exists():
            result["agents"] = {"name": name, "content": read_file(path, MAX_RULES).decode("utf8")}
            break
    # Optional notes must not block a workspace or silently inject a partial document.
    try:
        path = inside(root, "MEMORY.md")
        if path.exists():
            result["memory"] = read_file(path, MAX_MEMORY).decode("utf8")
    except (OSError, ValueError, RuntimeError) as error:
        result["warning"] = "Skipped MEMORY.md: " + str(error)
    return result


def put(path, data, expected=None):
    if len(data) > MAX_FILE or (path.exists() and not path.is_file()):
        raise ValueError("Not a regular file or exceeds 16 MiB")
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        temp = Path(f.name)
        try:
            f.write(data)
            f.close()
            if expected and hashlib.sha256(read_file(path, MAX_FILE)).hexdigest() != expected:
                raise ValueError("File changed during edit. Read it again.")
            if path.exists():
                temp.chmod(stat.S_IMODE(path.stat().st_mode) & 0o777)
            os.replace(temp, path)
        finally:
            if temp.exists():
                temp.unlink()


def stop_group(proc):
    # Keep the leader unreaped until after KILL. Its PID cannot be reused
    # while we still need the group ID, even if only a grandchild ignores TERM.
    try:
        os.killpg(proc.pid, signal.SIGTERM)
        time.sleep(0.75)
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except PermissionError:
            # Darwin can report EPERM when TERM left only an unreaped
            # leader. After reaping, only probe existence, never signal a
            # potentially reused PID. Confirm success only on ESRCH.
            if sys.platform != "darwin":
                raise
            proc.wait(timeout=1)
            try:
                os.killpg(proc.pid, 0)
            except ProcessLookupError:
                return
            raise
    except ProcessLookupError:
        pass
    proc.wait(timeout=1)


def run_shell(command):
    cancelled = False

    def cancel(*_):
        nonlocal cancelled
        cancelled = True

    for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, cancel)
    # Only the worker reads the SSH input. A close before launch cancels too.
    if cancelled or select.select([0], [], [], 0)[0]:
        return 130
    proc = subprocess.Popen(["bash", "-c", command], start_new_session=True,
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    try:
        # Pi consumes a single combined stream. Keep watching stdin even when
        # output is backpressured or the shell has left a child holding the pipe.
        pending = b""
        while not cancelled:
            readers = [0]
            if not pending and not proc.stdout.closed:
                readers.append(proc.stdout)
            ready, writable, _ = select.select(readers, [1] if pending else [], [], 0.1)
            if 0 in ready or cancelled:
                break
            if proc.stdout in ready:
                pending = memoryview(os.read(proc.stdout.fileno(), 65536))
                if not pending:
                    proc.stdout.close()
            if writable:
                written = os.write(1, pending[:select.PIPE_BUF])
                pending = pending[written:]
            if proc.stdout.closed and proc.poll() is not None:
                return proc.returncode if proc.returncode >= 0 else 128 - proc.returncode
        return 130
    finally:
        if proc.returncode is None:
            stop_group(proc)
        proc.stdout.close()


def main(req):
    op, data = req["op"], req["data"]
    os.chdir(req["root"])
    root = Path.cwd()
    if root == Path("/"):
        raise ValueError("Choose a project directory below /")
    if op == "probe":
        return project_context(root)
    if op == "shell":
        sys.exit(run_shell(data["command"]))
    if op not in ("ls", "read", "write"):
        raise ValueError("Unknown operation")
    path = inside(root, data["path"])
    if op == "ls":
        found = []
        with os.scandir(path) as entries:
            for e in entries:
                if (not e.name.startswith(data["prefix"]) or not e.name.isprintable()
                        or not e.name.encode("utf8", "ignore") or e.name == ".git"):
                    continue
                try:
                    inside(root, e.path)
                except (ValueError, RuntimeError, OSError):
                    continue
                found.append(e.name + ("/" if e.is_dir() else ""))
                if len(found) >= 100:
                    break
        return sorted(found)
    if op == "read":
        return base64.b64encode(read_file(path, MAX_FILE)).decode("ascii")
    put(path, data["text"].encode("utf8"), data.get("expected"))
    return True


if __name__ == "__main__":
    try:
        # A JSON line for shell requests, or the complete JSON at EOF for file operations.
        print(json.dumps(main(json.loads(sys.stdin.buffer.readline().decode("utf-8")))))
    except Exception as e:
        print("SSH workspace:", e, file=sys.stderr)
        sys.exit(1)
