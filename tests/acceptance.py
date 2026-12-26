"""One-command macOS/Linux regression. See tests/README.md."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import platform
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
WORKSPACE = ROOT/"pi-remote-workspace"
STAGES = {
    "remote-workspace": ["workspace", "sessions", "host-key", "idle-recovery", "reload",
                         "esc-manual", "esc-model", "hybrid", "exit"],
    "obsidian": ["local-log", "remote-log", "summary-privacy-exit"],
    "recall": ["navigation", "questions", "tools-exit"],
}
TERMINALS = {
    "pty": tuple(STAGES),
    "fullscreen": tuple(STAGES),
    "tmux": ("remote-workspace", "obsidian"),
}
SUITES = (("remote-workspace", "workspace"), ("obsidian", "obsidian"), ("recall", "view"))
PROFILES = ("quick", "full")


def expected_cases(profile):
    cases = [kind + "/" + suite for suite, _ in SUITES for kind in ("types", "unit")]
    if profile == "full":
        cases += [mode + "/" + suite for mode, suites in TERMINALS.items() for suite in suites]
    return cases


def summarize(results, profile):
    """Fail closed for incomplete/duplicate coverage (including empty reports)."""
    if not any(row["case"] == "preflight" and row["status"] == "FAIL" for row in results):
        expected = Counter(expected_cases(profile))
        actual = Counter(row["case"] for row in results)
        if actual != expected or any(row["status"] not in ("PASS", "FAIL", "SKIP") for row in results):
            results.append(dict(case="coverage", status="FAIL",
                                reason="unexpected, duplicate or missing case results"))
    counts = Counter(r["status"] for r in results)
    summary = {k: counts[k] for k in ("PASS", "FAIL", "SKIP")}
    outcome = "FAIL" if counts["FAIL"] else "SKIP" if counts["SKIP"] else "PASS"
    return outcome, summary


def environment(root):
    tools = root/"tools"
    tools.mkdir()
    for binary in ("node", "npm", "tmux"):
        exe = shutil.which(binary)
        if exe:
            (tools/binary).symlink_to(Path(exe).absolute())
    for name in ("python3", "python"):  # The worker suite checks both interpreter names.
        (tools/name).symlink_to(sys.executable)
    return dict(PATH=f"{tools}:/usr/bin:/bin:/usr/sbin:/sbin", HOME=str(root), TMPDIR=str(root),
                LANG="en_US.UTF-8", SHELL="/bin/sh", PI_OFFLINE="1", NO_PROXY="127.0.0.1",
                GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null")


def setup(root, env, profile="full"):
    """Explicit opt-in to download test dependencies into this run's private directory."""
    for name in ("package.json", "package-lock.json"):
        shutil.copyfile(WORKSPACE/name, root/name)
    python = root/"venv/bin/python"
    install_env = dict(env, PIP_CONFIG_FILE=os.devnull, NPM_CONFIG_USERCONFIG=os.devnull)
    # Only dependency installation may use anonymous proxies and system CA bundles.
    for key in ("HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"):
        if re.fullmatch(r"https?://[A-Za-z0-9.-]+(:[0-9]+)?/?", os.getenv(key, "")):
            install_env[key] = os.environ[key]
    for key in ("NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE"):
        if os.getenv(key):
            install_env[key] = os.environ[key]
    commands = [["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"]]
    if profile == "full":
        commands += [[sys.executable, "-I", "-m", "venv", str(root/"venv")],
                     [str(python), "-I", "-m", "pip", "install", "--disable-pip-version-check",
                      "--no-input", "pexpect==4.9.0", "asyncssh==2.25.0"]]
    for cmd in commands:
        subprocess.run(cmd, env=install_env,
                       cwd=root, timeout=240, check=True, stdout=subprocess.DEVNULL)
    return str(python) if profile == "full" else sys.executable


def tmux_blocker(env):
    if not shutil.which("tmux", path=env["PATH"]):
        return "tmux not installed"
    try:
        with socket.socket(socket.AF_UNIX) as probe:
            probe.bind(str(Path(env["HOME"])/"probe"))
    except OSError as exc:
        return f"Unix socket unavailable ({exc.strerror})"
    return ""


def stage_results(names, log, ok):
    passed = [line[6:] for line in log.splitlines() if line.startswith("CHECK ")]
    if passed != names[:len(passed)] or len(passed) >= len(names):
        return {name: "FAIL" for name in names}
    result = dict.fromkeys(names, "SKIP")
    for name in passed:
        result[name] = "PASS"
    result[names[len(passed)]] = "PASS" if ok and passed == names[:-1] else "FAIL"
    return result


def run_case(root, env, python, suite, mode, blocker):
    label = mode + "/" + suite
    stages = STAGES[suite]
    if blocker:
        return dict(case=label, status="SKIP", reason=blocker, stages=dict.fromkeys(stages, "SKIP"))
    work = root/mode/suite
    work.mkdir(parents=True)
    start = time.monotonic()
    log, ok, reason = "", False, ""
    try:
        cmd = [python, "-Bu", str(ROOT/"tests/scenario.py"), suite, mode]
        proc = subprocess.run(cmd, cwd=work, env=dict(env, HOME=str(work), TMPDIR=str(work)),
                              capture_output=True, timeout=240)
        log = proc.stdout.decode(errors="replace")
        ok = proc.returncode == 0 and log.endswith("SCENARIO_DONE\n")
        if not ok:
            reason = f"scenario exit {proc.returncode}"
            print(label, proc.stderr.decode(errors="replace")[-2200:], file=sys.stderr)
    except subprocess.TimeoutExpired as exc:
        log = (exc.stdout or b"").decode(errors="replace")
        reason = "timeout (240 s)"
    except OSError as exc:
        reason = exc.strerror
    finally:
        if mode == "tmux" and (work/"mux").exists():
            subprocess.run(["tmux", "-S", str(work/"mux"), "kill-server"],
                           env=env, capture_output=True, timeout=5)
    checks = stage_results(stages, log, ok)
    status = "FAIL" if "FAIL" in checks.values() else "PASS"
    return dict(case=label, status=status, seconds=round(time.monotonic()-start, 2),
                reason=reason, stages=checks)


def unit(root, env, suite, test):
    folder = root/f"pi-{suite}"
    (folder/"tests").mkdir(parents=True)
    for name in ["index.ts", f"tests/{test}.test.mjs"] + (
            ["permissions.ts", "local.ts", "transport.ts", "worker.py", "tsconfig.json"] if suite == "remote-workspace" else []):
        shutil.copyfile(ROOT/f"pi-{suite}"/name, folder/name)
    (folder/"package.json").write_text('{"type":"module","private":true}')
    check = ["tsc", "--noEmit"]
    if suite != "remote-workspace":
        check += ["--module", "NodeNext", "--target", "ES2023", "--strict", "--skipLibCheck", "index.ts"]
    # Node can report an empty file as one passing test. Keep the Recall baseline from PR #15.
    minimum = 11 if suite == "recall" else 1
    for kind, cmd in [("types", check), ("unit", ["node", "--test", "--test-reporter=tap", f"tests/{test}.test.mjs"])]:
        label = kind + "/" + suite
        try:
            proc = subprocess.run(cmd, env=env, cwd=folder, capture_output=True, text=True, timeout=120)
            counts = {k: int(v) for k, v in re.findall(r"^# (tests|pass|fail|skipped|todo) (\d+)$", proc.stdout, re.M)}
            ok = proc.returncode == 0 and (kind == "types" or
                 (counts.get("pass", 0) >= minimum and counts["pass"] == counts.get("tests")))
            if not ok:
                failures = re.findall(r"^not ok .*?(?=^  \.\.\.|\Z)", proc.stdout, re.M | re.S)
                print(label, ("".join(failures) or proc.stdout + proc.stderr)[-2500:], file=sys.stderr)
            yield dict(case=label, status="PASS" if ok else "FAIL", **counts)
        except (OSError, subprocess.TimeoutExpired) as exc:
            yield dict(case=label, status="FAIL", reason=type(exc).__name__)


def execute(root, bootstrap, info, profile="full"):
    env = environment(root)
    modules = root/"node_modules"
    info["commit"] = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, env=env, capture_output=True,
                                    text=True).stdout.strip() or "unknown"
    if bootstrap:
        python = setup(root, env, profile)
    else:
        python = sys.executable
        modules.symlink_to(WORKSPACE/"node_modules", target_is_directory=True)
    missing = [name for name in ["pi", "tsc"] if not (modules/".bin"/name).is_file()]
    if missing:
        raise RuntimeError("missing " + ", ".join(missing) + ", prepare dependencies or use --setup")
    env["PI_TEST_BIN"] = str(modules/".bin")
    env["PATH"] = env["PI_TEST_BIN"] + ":" + env["PATH"]
    info["node"] = subprocess.check_output(["node", "-v"], env=env, text=True).strip()
    info["pi"] = json.loads((modules/"@earendil-works/pi-coding-agent/package.json").read_text())["version"]
    # Both profiles exercise the isolated installer in the workspace unit suite.
    shutil.copyfile(ROOT/"install.sh", root/"install.sh")
    # Never inspect interactive prerequisites in quick mode.
    for suite, name in SUITES:
        yield from unit(root, env, suite, name)
    if profile == "quick":
        return

    def probe(module):
        proc = subprocess.run([python, "-I", "-c", f"import {module}; print({module}.__version__)"],
                              env=env, cwd=root, capture_output=True, text=True)
        if proc.returncode:
            return f"missing or unusable {module}"
        info[module] = proc.stdout.strip()
        return ""

    pty = probe("pexpect")
    ssh = probe("asyncssh") if shutil.which("ssh", path=env["PATH"]) else "missing OpenSSH client"
    yield from interactive(root, env, python, pty, ssh, tmux_blocker(env))


def interactive(root, env, python, pty, ssh, mux):
    # Start the long SSH suites together so tmux does not wait behind short cases.
    # Each scenario has its own HOME, loopback ports and tmux socket.
    with ThreadPoolExecutor(max_workers=3) as pool:
        jobs = {}
        for suite in STAGES:
            blocker = pty or (ssh if suite != "recall" else "")
            for mode, suites in TERMINALS.items():
                if suite in suites:
                    reason = blocker or (mux if mode == "tmux" else "")
                    jobs[mode, suite] = pool.submit(run_case, root, env, python, suite, mode, reason)
        # Preserve the original terminal-major report order.
        for mode, suites in TERMINALS.items():
            for suite in suites:
                yield jobs[mode, suite].result()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", choices=PROFILES, default="full",
                        help="quick: type/unit checks only; full: also terminal cases (default)")
    parser.add_argument("--setup", action="store_true", help="download dependencies to a disposable directory")
    parser.add_argument("--report", type=Path, help="new JSON file (never overwrite)")
    args = parser.parse_args()
    if not __debug__ or os.geteuid() == 0:
        parser.error("Run as a non-root user without -O")
    if args.report and (args.report.exists() or args.report.is_symlink()):
        parser.error("Choose a new report path")
    os.umask(0o077)
    info = dict(system=platform.system(), architecture=platform.machine(), python=platform.python_version(),
                started=datetime.now(timezone.utc).isoformat(), setup=args.setup,
                profile=args.profile, expected_cases=expected_cases(args.profile))
    results = []
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="pi-") as tmp:
        try:
            for row in execute(Path(tmp).resolve(), args.setup, info, args.profile):
                results.append(row)
                print(row["status"], row["case"], row.get("reason", ""), flush=True)
        except (OSError, subprocess.SubprocessError, RuntimeError, ValueError) as exc:
            print("FAIL preflight", exc, file=sys.stderr)
            results.append(dict(case="preflight", status="FAIL", reason=str(exc)))
    outcome, summary = summarize(results, args.profile)
    print(outcome, summary)
    if args.report:
        with args.report.open("x", encoding="utf-8") as out:
            json.dump(dict(environment=info, status=outcome, summary=summary, results=results),
                      out, indent=2, ensure_ascii=False)
            out.write("\n")
    return {"PASS": 0, "FAIL": 1, "SKIP": 2}[outcome]


if __name__ == "__main__":
    sys.exit(main())
