"""Harness checks, independent of Pi, OpenSSH and a running tmux server."""
import os
from pathlib import Path
import runpy
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, call, patch

import acceptance as suite


class Harness(unittest.TestCase):
    def test_default_install_only_includes_repository_extensions(self):
        for args in ([], ["--force"]):
            with self.subTest(args=args), tempfile.TemporaryDirectory() as home:
                env = {"HOME": home, "PATH": os.environ["PATH"]}
                subprocess.run(["sh", str(suite.ROOT / "install.sh"), *args], env=env, cwd=home,
                               check=True, capture_output=True)
                installed = Path(home) / ".pi/agent/extensions"
                self.assertEqual({p.name for p in installed.iterdir()},
                                 {"pi-exit", "pi-recall", "pi-remote-workspace", "pi-obsidian"})

    def test_partial_failure_skips_only_remaining_steps(self):
        stages = suite.STAGES["obsidian"]
        self.assertEqual(suite.stage_results(stages, "CHECK local-log\n", False),
                         {"local-log": "PASS", "remote-log": "FAIL", "summary-privacy-exit": "SKIP"})

    def test_missing_or_out_of_order_checkpoint_fails(self):
        for text in ["", "CHECK remote-log\n", "CHECK local-log\nCHECK local-log\n"]:
            self.assertIn("FAIL", suite.stage_results(suite.STAGES["obsidian"], text, True).values())

    def test_missing_tmux_never_runs_a_plain_pty(self):
        with patch("acceptance.subprocess.run") as run:
            row = suite.run_case(None, {}, "", "remote-workspace", "tmux", "missing tmux")
            run.assert_not_called()
            self.assertEqual(row["status"], "SKIP")
            self.assertEqual(set(row["stages"].values()), {"SKIP"})

    def test_long_cases_start_first_without_changing_report_order_or_skip_rules(self):
        with patch("acceptance.ThreadPoolExecutor") as executor:
            submit = executor.return_value.__enter__.return_value.submit
            submit.side_effect = lambda fn, root, env, python, suite, mode, blocker: Mock(
                result=Mock(return_value=(mode + "/" + suite, blocker)))
            rows = list(suite.interactive(None, {}, "python", "", "", "no tmux"))
            executor.assert_called_once_with(max_workers=3)
            self.assertEqual([item.args[4:6] for item in submit.call_args_list],
                             [(name, mode) for name in ("remote-workspace", "obsidian")
                              for mode in ("pty", "fullscreen", "tmux")] +
                             [("recall", "pty"), ("recall", "fullscreen")])
            expected = suite.expected_cases("full")[len(suite.expected_cases("quick")):]
            self.assertEqual(rows, [(case, "no tmux" if case.startswith("tmux/") else "")
                                    for case in expected])

    def test_recall_needs_pexpect_but_not_ssh(self):
        with patch("acceptance.run_case", side_effect=lambda *args: args[-1]):
            for pty in ("", "no pexpect"):
                rows = list(suite.interactive(None, {}, "python", pty, "no ssh", ""))
                self.assertEqual(rows, [pty or "no ssh", pty or "no ssh", pty] * 2 +
                                 [pty or "no ssh"] * 2)

    def test_recall_scenario_uses_pinned_pi_without_servers(self):
        ui = Mock()
        with patch.dict("sys.modules", {"test_ui": ui, "pexpect": Mock(), "terminal": Mock()}), \
             patch("sys.path", sys.path.copy()), \
             patch.dict(os.environ, {"PI_TEST_BIN": "/isolated/bin"}):
            run = runpy.run_path(str(suite.ROOT/"tests/scenario.py"))["run"]
            with patch("subprocess.Popen") as ssh, patch("http.server.ThreadingHTTPServer") as http:
                for terminal, mode in (("pty", "regular"), ("fullscreen", "fullscreen")):
                    run("recall", terminal, Path("/isolated/home"))
                    self.assertEqual(ui.run.call_args.args, (Path("/isolated/home"), mode, "/isolated/bin/pi"))
                with self.assertRaises(ValueError):
                    run("recall", "tmux", Path("/isolated/home"))
                ssh.assert_not_called()
                http.assert_not_called()

    def test_recall_must_finish_all_stages_and_exit_cleanly(self):
        checks = b"CHECK navigation\nCHECK questions\n"
        for code, output in [(0, checks), (1, checks + b"SCENARIO_DONE\n"),
                             (0, b"SCENARIO_DONE\n")]:
            with tempfile.TemporaryDirectory() as d, patch("acceptance.subprocess.run") as run, \
                 patch("sys.stderr"):
                run.return_value = subprocess.CompletedProcess([], code, output, b"")
                row = suite.run_case(Path(d), {}, "python", "recall", "pty", "")
                self.assertEqual(row["status"], "FAIL")

    def test_recall_requires_all_view_tests_and_allows_growth(self):
        for total, passed, status in [(1, 1, "FAIL"), (10, 10, "FAIL"), (12, 11, "FAIL"),
                                      (11, 11, "PASS"), (12, 12, "PASS")]:
            with self.subTest(total=total, passed=passed), tempfile.TemporaryDirectory() as d, \
                 patch("acceptance.subprocess.run") as run, patch("sys.stderr"):
                tap = f"# tests {total}\n# pass {passed}\n# skipped {total - passed}\n"
                run.return_value = subprocess.CompletedProcess([], 0, tap, "")
                types, unit = suite.unit(Path(d), {}, "recall", "view")
                self.assertEqual(types["status"], "PASS")
                self.assertEqual(unit["status"], status)

    def test_environment_is_allowlisted(self):
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ, {
                "SSH_AUTH_SOCK": "synthetic", "OBSIDIAN_CLI": "synthetic",
                "TMUX": "synthetic", "OPENAI_API_KEY": "synthetic", "NODE_OPTIONS": "synthetic"}):
            env = suite.environment(Path(d))
            self.assertEqual(env["HOME"], d)
            self.assertNotIn("synthetic", env.values())

    def test_truncated_output_or_timeout_does_not_pass(self):
        output = b"CHECK local-log\nCHECK remote-log\n"
        for simulated in (subprocess.CompletedProcess([], 0, output, b""),
                          subprocess.TimeoutExpired([], 240, output=output)):
            with tempfile.TemporaryDirectory() as d, patch("acceptance.subprocess.run") as run:
                if isinstance(simulated, Exception):
                    run.side_effect = simulated
                else:
                    run.return_value = simulated
                row = suite.run_case(Path(d), {}, "python", "obsidian", "pty", "")
                self.assertEqual(row["status"], "FAIL")
                self.assertEqual(row["stages"]["summary-privacy-exit"], "FAIL")


class Profiles(unittest.TestCase):
    def rows(self, profile):
        return [dict(case=name, status="PASS") for name in suite.expected_cases(profile)]

    def test_expected_cases(self):
        self.assertEqual(suite.expected_cases("quick"), [
            "types/remote-workspace", "unit/remote-workspace", "types/obsidian", "unit/obsidian",
            "types/recall", "unit/recall"])
        self.assertEqual(suite.expected_cases("full"), suite.expected_cases("quick") + [
            "pty/remote-workspace", "pty/obsidian", "pty/recall",
            "fullscreen/remote-workspace", "fullscreen/obsidian", "fullscreen/recall",
            "tmux/remote-workspace", "tmux/obsidian"])

    def test_profile_success(self):
        for profile, count in (("quick", 6), ("full", 14)):
            self.assertEqual(suite.summarize(self.rows(profile), profile),
                             ("PASS", {"PASS": count, "FAIL": 0, "SKIP": 0}))

    def test_skip_and_failure_precedence(self):
        rows = self.rows("full")
        rows[-1]["status"] = "SKIP"
        self.assertEqual(suite.summarize(rows, "full")[0], "SKIP")
        rows[0]["status"] = "FAIL"
        self.assertEqual(suite.summarize(rows, "full")[0], "FAIL")

    def test_incomplete_duplicate_unexpected_results_fail(self):
        rows = self.rows("full")
        for malformed in ([], rows[:-1], rows + [rows[0]], self.rows("quick"),
                          rows[:-1] + [dict(case="unknown", status="PASS")],
                          rows[:-1] + [dict(case=rows[-1]["case"], status="UNKNOWN")]):
            with self.subTest(rows=malformed):
                self.assertEqual(suite.summarize(malformed, "full")[0], "FAIL")

    def test_preflight_failure_is_preserved(self):
        rows = [dict(case="preflight", status="FAIL")]
        self.assertEqual(suite.summarize(rows, "quick"),
                         ("FAIL", {"PASS": 0, "FAIL": 1, "SKIP": 0}))

    def test_quick_setup_only_installs_locked_node_dependencies(self):
        with tempfile.TemporaryDirectory() as d, patch("acceptance.subprocess.run") as run:
            suite.setup(Path(d), {}, "quick")
            run.assert_called_once()
            self.assertEqual(run.call_args.args[0],
                             ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"])

    def test_quick_execution_never_probes_or_runs_interactive_scenarios(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            modules = root/"node_modules"
            (modules/".bin").mkdir(parents=True)
            for name in ("pi", "tsc"):
                (modules/".bin"/name).touch()
            package = modules/"@earendil-works/pi-coding-agent"
            package.mkdir(parents=True)
            (package/"package.json").write_text('{"version":"synthetic"}')
            with patch("acceptance.setup", return_value="unused"), \
                 patch("acceptance.subprocess.run") as run, \
                 patch("acceptance.subprocess.check_output", return_value="v24"), \
                 patch("acceptance.tmux_blocker") as mux, \
                 patch("acceptance.run_case") as scenario, \
                 patch("acceptance.unit", side_effect=lambda _, env, name, test: [
                     dict(case=kind + "/" + name, status="PASS") for kind in ("types", "unit")]):
                info = {}
                run.return_value.stdout = "synthetic-commit"
                results = list(suite.execute(root, True, info, "quick"))
                self.assertEqual((root/"install.sh").read_bytes(), (suite.ROOT/"install.sh").read_bytes())
                self.assertEqual(results, self.rows("quick"))
                run.assert_called_once()  # Only git rev-parse; no interactive dependency import.
                mux.assert_not_called()
                scenario.assert_not_called()


class GroupShutdown(unittest.TestCase):
    def test_darwin_permission_error_requires_proof_of_group_exit(self):
        stop = runpy.run_path(str(suite.WORKSPACE/"worker.py"))["stop_group"]
        for probe in (ProcessLookupError(), PermissionError(), None):
            proc = Mock(pid=12345)
            with self.subTest(probe=probe), patch("sys.platform", "darwin"), patch("time.sleep"), \
                    patch("os.killpg", side_effect=[None, PermissionError(), probe]) as kill:
                if isinstance(probe, ProcessLookupError):
                    stop(proc)
                else:
                    with self.assertRaises(PermissionError):
                        stop(proc)
                proc.wait.assert_called_once_with(timeout=1)
                self.assertEqual(kill.call_args_list, [call(proc.pid, signal.SIGTERM),
                                 call(proc.pid, signal.SIGKILL), call(proc.pid, 0)])

    def test_linux_permission_error_propagates(self):
        stop = runpy.run_path(str(suite.WORKSPACE/"worker.py"))["stop_group"]
        with patch("sys.platform", "linux"), patch("time.sleep"), \
                patch("os.killpg", side_effect=[None, PermissionError()]) as kill:
            with self.assertRaises(PermissionError):
                stop(Mock(pid=12345))
            self.assertEqual(kill.call_count, 2)


if __name__ == "__main__":
    unittest.main()
