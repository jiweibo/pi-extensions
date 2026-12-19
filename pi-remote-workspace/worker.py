"""One request, one SSH process. Sent by piw over SSH, never installed on the server."""
import base64
import hashlib
import json
import os
import re
import signal
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

MAX_FILE = 16 * 1024 * 1024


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


def shell(command, conda):
    if not conda:
        return ["bash", "-c", command]
    # Positional parameters keep paths and environment names out of shell syntax.
    return ["bash", "-c", 'source "$1" && conda activate "$2" && exec bash -c "$3"',
            "piw", os.path.expanduser(conda["script"]), conda["env"], command]


def process_stamp(pid):
    # Linux /proc field 22 is the process start time. Include boot ID to detect restarts.
    try:
        fields = Path("/proc/%d/stat" % pid).read_text().rsplit(") ", 1)[1].split()
        if fields[0] == "Z" or int(fields[2]) != pid:
            return None
        return Path("/proc/sys/kernel/random/boot_id").read_text().strip() + "." + fields[19]
    except (FileNotFoundError, ProcessLookupError, PermissionError):
        return None


# This tiny supervisor owns a new process group. It records the child's exit even for nonzero returns.
SUPERVISOR = """
import os, signal, subprocess, sys, json
signal.signal(signal.SIGHUP, signal.SIG_IGN)
signal.signal(signal.SIGTERM, lambda *args: None)
job = sys.argv[1]
code = 125
try:
    code = subprocess.call(json.load(sys.stdin), stdin=subprocess.DEVNULL)
finally:
    with open(job + '/exit.tmp', 'w') as f:
        f.write(str(code))
    os.replace(job + '/exit.tmp', job + '/exit')
"""


def status(job):
    result = {"id": job.name, "state": "unknown"}
    if (job / "exit").is_file():
        code = int((job / "exit").read_text())
        return dict(result, state="done" if code == 0 else "failed", code=code)
    if (job / "process").is_file():
        pid, stamp = json.loads((job / "process").read_text())
        if stamp and stamp == process_stamp(pid):
            return dict(result, state="running", pid=pid)
    return result


def jobs(req):
    op, data = req["op"], req["data"]
    base = Path.home() / ".local/state/pi-remote" / req["key"] / "jobs"
    valid = re.compile(r"[0-9a-f]{16}")
    if op == "jobs":
        if not base.exists():
            return []
        items = (j for j in base.iterdir() if valid.fullmatch(j.name) and j.is_dir())
        return [status(j) for j in sorted(items, reverse=True)[:30]]
    if not valid.fullmatch(data["id"]):
        raise ValueError("Invalid job id")
    job = base / data["id"]
    if op == "submit":
        if not Path("/proc/sys/kernel/random/boot_id").exists():
            raise RuntimeError("Background jobs require Linux /proc")
        job.mkdir(mode=0o700, parents=True, exist_ok=False)
        with (job / "log").open("xb") as log:
            p = subprocess.Popen([sys.executable, "-I", "-c", SUPERVISOR, str(job)],
                                 stdin=subprocess.PIPE, stdout=log, stderr=subprocess.STDOUT,
                                 start_new_session=True, close_fds=True)
            (job / "process").write_text(json.dumps([p.pid, process_stamp(p.pid)]))
            p.stdin.write(json.dumps(shell(data["command"], req.get("conda"))).encode())
            p.stdin.close()
        return status(job)
    if not job.is_dir():
        raise ValueError("Unknown job in this workspace")
    info = status(job)
    if op == "log":
        with (job / "log").open("rb") as stream:
            stream.seek(max(0, os.fstat(stream.fileno()).st_size - 16384))
            info["tail"] = "\n".join(stream.read().decode("utf8", "replace").splitlines()[-60:])
    if op == "stop":
        if info["state"] != "running":
            raise ValueError("No verified running job")
        os.killpg(info["pid"], signal.SIGTERM)
        info["state"] = "stop requested"
    return info


def revision():
    # Report committed state only. No status, diff, fetch or worktree scan.
    def git(*args):
        return subprocess.run(["git", "--no-optional-locks", *args], timeout=2, check=True,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True).stdout.strip()

    try:
        head = git("rev-parse", "--verify", "HEAD")
        branch = git("rev-parse", "--abbrev-ref", "HEAD")
        if re.fullmatch(r"[a-f0-9]{40}|[a-f0-9]{64}", head):
            return {"head": head, "branch": branch}
    except (OSError, UnicodeError, subprocess.SubprocessError):
        pass
    return None


def main(req):
    op, data = req["op"], req["data"]
    if op in ("jobs", "status", "log", "stop"):
        return jobs(req)
    os.chdir(req["root"])
    root = Path.cwd()
    if op == "git":
        return revision()
    if op == "probe":
        agents = inside(root, "AGENTS.md") if req["agents"] else None
        content = read_file(agents, 65536).decode("utf8") if agents and agents.exists() else None
        if req.get("conda") and data.get("checkConda", True):
            subprocess.run(shell("true", req["conda"]), stdout=sys.stderr, check=True, timeout=20)
        return {"agents": content, "root": str(root)}
    if op == "gpu":
        cmd = ["nvidia-smi", "--query-gpu=index,utilization.gpu,memory.used,memory.total,temperature.gpu",
               "--format=csv,noheader,nounits"]
        return subprocess.check_output(cmd, timeout=5, text=True).splitlines()
    if op == "shell":
        os.execvp("bash", shell(data["command"], req.get("conda")))
    if op == "submit":
        return jobs(req)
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
    if op == "write":
        put(path, data["text"].encode("utf8"), data.get("expected"))
        return True
    raise ValueError("Unknown operation")


try:
    print(json.dumps(main(json.load(sys.stdin))))
except Exception as e:
    print("piw:", e, file=sys.stderr)
    sys.exit(1)
