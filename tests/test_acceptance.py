"""Harness checks, independent of Pi, OpenSSH and a running tmux server."""
import os
from pathlib import Path
import runpy
import signal
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, call, patch

import acceptance as suite


class Harness(unittest.TestCase):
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
