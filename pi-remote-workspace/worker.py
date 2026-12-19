"""One request, one SSH process. Sent by piw over SSH, never installed on the server."""
import base64
import hashlib
import json
import os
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


def main(req):
    op, data = req["op"], req["data"]
    os.chdir(req["root"])
    root = Path.cwd()
    if op == "probe":
        agents = inside(root, "AGENTS.md") if req["agents"] else None
        content = read_file(agents, 65536).decode("utf8") if agents and agents.exists() else None
        if req.get("conda"):
            subprocess.run(shell("true", req["conda"]), stdout=sys.stderr, check=True, timeout=20)
        return {"agents": content, "root": str(root)}
    if op == "shell":
        os.execvp("bash", shell(data["command"], req.get("conda")))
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


try:
    print(json.dumps(main(json.load(sys.stdin))))
except Exception as e:
    print("piw:", e, file=sys.stderr)
    sys.exit(1)
