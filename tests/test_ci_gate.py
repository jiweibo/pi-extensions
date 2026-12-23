"""Offline workflow tests. Execute the actual scope and gate programs, not a copy."""
import contextlib
import io
import itertools
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import yaml


WORKFLOW = Path(__file__).resolve().parents[1] / ".github/workflows/acceptance.yml"
# BaseLoader keeps "on" and the Actions expression strings intact.
CI = yaml.load(WORKFLOW.read_text(encoding="utf-8"), Loader=yaml.BaseLoader)
JOBS = CI["jobs"]
SELECT = next(s for s in JOBS["scope"]["steps"] if s.get("id") == "select")
GATE = JOBS["gate"]
EVALUATE, CANCEL = GATE["steps"]
ENV = dict(PATH=os.environ["PATH"], GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")


class Scope(unittest.TestCase):
    def git(self, *args):
        return subprocess.check_output(
            ["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", *args],
            cwd=self.repo, env=ENV, text=True).strip()

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "-qm", "fixture")
        return self.git("rev-parse", "HEAD")

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name) / "repo"
        self.repo.mkdir()
        self.git("init", "-q", "-b", "main")
        (self.repo / "code.ts").write_text("original")
        (self.repo / "README.md").write_text("original")
        self.base = self.commit()

    def select(self, head="", event="pull_request", profile="", error=False):
        output = self.repo.parent / "output"
        output.write_text("")
        proc = subprocess.run(
            [sys.executable, "-I", "-c", SELECT["run"]], cwd=self.repo,
            env=dict(ENV, GITHUB_OUTPUT=str(output), GITHUB_EVENT_NAME=event,
                     BASE=self.base, HEAD_SHA=head, PROFILE=profile),
            text=True, capture_output=True)
        if error:
            self.assertNotEqual(proc.returncode, 0)
            self.assertEqual(output.read_text(), "")
            return
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return output.read_text().strip()

    def test_docs_license_and_nontrivial_names(self):
        (self.repo / "README.md").unlink()
        (self.repo / "LICENSE").touch()
        (self.repo / "docs").mkdir()
        (self.repo / "docs/空 格\nexample.md").touch()
        head = self.commit()
        for event in ("pull_request", "merge_group"):
            self.assertEqual(self.select(head, event), "mode=docs")

    def test_base_progress_does_not_change_pr_scope(self):
        self.git("checkout", "-qb", "feature")
        (self.repo / "README.md").unlink()
        head = self.commit()
        self.git("checkout", "-q", "main")
        (self.repo / "other.py").touch()
        self.base = self.commit()
        self.assertEqual(self.select(head), "mode=docs")

    def test_earlier_code_change_and_large_docs_tail(self):
        (self.repo / "z.ts").touch()
        self.commit()
        for i in range(305):
            (self.repo / f"{i}.md").touch()
        self.assertEqual(self.select(self.commit()), "mode=full")

    def test_rename_from_code_and_delete_code(self):
        (self.repo / "code.ts").rename(self.repo / "code.md")
        self.assertEqual(self.select(self.commit()), "mode=full")
        (self.repo / "code.md").unlink()
        self.assertEqual(self.select(self.commit()), "mode=full")

    def test_workflow_and_non_root_license(self):
        for path in (".github/workflows/acceptance.yml", "docs/LICENSE", "docs/README.md.py"):
            dest = self.repo / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.touch()
            self.assertEqual(self.select(self.commit()), "mode=full")
            self.git("reset", "--hard", self.base)

    def test_empty_or_invalid_diff_cannot_exempt(self):
        self.assertEqual(self.select(self.base), "mode=full")
        for sha in ("", "0" * 40):
            self.select(sha, error=True)

    def test_non_pr_events(self):
        self.assertEqual(self.select(event="push", profile="quick"), "mode=full")
        for profile in ("quick", "full"):
            self.assertEqual(self.select(event="workflow_dispatch", profile=profile), f"mode={profile}")
        self.select(event="workflow_dispatch", profile="other", error=True)
        self.select(event="other", error=True)


class Gate(unittest.TestCase):
    def check(self, mode, linux, mac, *, event="pull_request", profile="", scope="success"):
        proc = subprocess.run(
            ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", EVALUATE["run"]],
            env=dict(ENV, GITHUB_EVENT_NAME=event, PROFILE=profile, MODE=mode,
                     SCOPE=scope, LINUX=linux, MACOS=mac), capture_output=True, text=True)
        self.assertIn(proc.returncode, (0, 1), proc.stderr)
        return proc.returncode == 0

    def test_all_pr_job_results(self):
        results = ("success", "failure", "cancelled", "skipped")
        for mode, scope, linux, mac in itertools.product(("full", "docs"), results, results, results):
            with self.subTest(mode=mode, scope=scope, linux=linux, mac=mac):
                required = "success" if mode == "full" else "skipped"
                self.assertEqual(self.check(mode, linux, mac, scope=scope),
                                 scope == "success" and linux == mac == required)

    def test_unknown_incomplete_and_quick_pr(self):
        for mode in ("", "unknown", "quick"):
            for mac in ("success", "skipped"):
                self.assertFalse(self.check(mode, "success", mac))
        for status in ("", "neutral", "timed_out", "SKIP", "FAIL"):
            self.assertFalse(self.check("full", "success", status))
            self.assertFalse(self.check("docs", status, "skipped"))

    def test_dispatch_and_push_are_separate(self):
        manual = "workflow_dispatch"
        self.assertTrue(self.check("quick", "success", "skipped", event=manual, profile="quick"))
        self.assertFalse(self.check("quick", "success", "skipped", event=manual, profile="full"))
        self.assertFalse(self.check("quick", "failure", "skipped", event=manual, profile="quick"))
        self.assertTrue(self.check("full", "success", "success", event=manual, profile="full"))
        self.assertFalse(self.check("full", "success", "skipped", event=manual, profile="full"))
        for event in ("push", "merge_group"):
            self.assertTrue(self.check("full", "success", "success", event=event))
            self.assertFalse(self.check("quick", "success", "skipped", event=event))
        self.assertTrue(self.check("docs", "skipped", "skipped", event="merge_group"))

    def test_harness_exit_codes_reach_gate(self):
        # Synthesize only the case rows. Exercise the real CLI, JSON and exit-code logic.
        harness = runpy.run_path(str(Path(__file__).with_name("acceptance.py")))
        for profile, job in (("quick", "linux-quick"), ("full", "macos-full")):
            steps = JOBS[job]["steps"]
            command, = [s["run"] for s in steps if "tests/acceptance.py " in s.get("run", "")]
            self.assertEqual(command, f'python3 -I tests/acceptance.py --profile {profile} '
                             f'--setup --report "$RUNNER_TEMP/pi-{profile}.json"')
            for status, code in (("PASS", 0), ("FAIL", 1), ("SKIP", 2)):
                rows = [dict(case=c, status="PASS") for c in harness["expected_cases"](profile)]
                rows[-1]["status"] = status
                with self.subTest(profile=profile, status=status), tempfile.TemporaryDirectory() as tmp:
                    report = Path(tmp) / "report.json"
                    args = ["acceptance.py", "--profile", profile, "--setup", "--report", str(report)]
                    main = harness["main"]
                    with patch.dict(main.__globals__, execute=lambda *_: rows), patch.object(sys, "argv", args), \
                            contextlib.redirect_stdout(io.StringIO()):
                        rc = main()
                    self.assertEqual(rc, code)
                    self.assertEqual(json.loads(report.read_text())["status"], status)
                    result = "success" if rc == 0 else "failure"
                    if profile == "quick":
                        ok = self.check("full", result, "success" if not rc else "skipped")
                    else:
                        ok = self.check("full", "success", result)
                    self.assertEqual(ok, status == "PASS")

    def test_cancellation(self):
        self.assertEqual(GATE["if"], "${{ always() }}")
        self.assertEqual(EVALUATE["if"], "${{ !cancelled() }}")
        self.assertEqual(CANCEL["if"], "${{ cancelled() }}")
        self.assertEqual(subprocess.run(["bash", "-ec", CANCEL["run"]], env=ENV).returncode, 1)

    def test_workflow_contract(self):
        self.assertEqual(CI["on"]["pull_request"], {"branches": ["main"]})
        self.assertIn("merge_group", CI["on"])
        self.assertIn("github.event_name", CI["concurrency"]["group"])
        self.assertIn("inputs.profile", CI["concurrency"]["group"])
        self.assertEqual(" ".join(GATE["name"].split()),
                         "${{ (github.event_name == 'pull_request' || github.event_name == 'merge_group') "
                         "&& 'Pi acceptance gate' || format('Pi {0} {1} summary', "
                         "github.event_name, inputs.profile || 'full') }}")
        self.assertCountEqual(GATE["needs"], ["scope", "linux-quick", "macos-full"])
        self.assertEqual(JOBS["scope"]["outputs"]["mode"], "${{ steps.select.outputs.mode }}")
        self.assertEqual(JOBS["scope"]["steps"][0]["with"]["fetch-depth"], "0")
        self.assertEqual(JOBS["linux-quick"]["needs"], "scope")
        self.assertEqual(JOBS["linux-quick"]["if"],
                         "${{ needs.scope.outputs.mode == 'full' || needs.scope.outputs.mode == 'quick' }}")
        self.assertEqual(EVALUATE["env"], {
            "SCOPE": "${{ needs.scope.result }}", "MODE": "${{ needs.scope.outputs.mode }}",
            "LINUX": "${{ needs.linux-quick.result }}", "MACOS": "${{ needs.macos-full.result }}",
            "PROFILE": "${{ inputs.profile }}",
        })
        self.assertCountEqual(JOBS["macos-full"]["needs"], ["scope", "linux-quick"])
        self.assertIn("needs.scope.outputs.mode == 'full'", JOBS["macos-full"]["if"])
        self.assertIn("needs.linux-quick.result == 'success'", JOBS["macos-full"]["if"])
        for job in JOBS.values():
            self.assertNotIn("continue-on-error", job)
            for step in job["steps"]:
                self.assertNotIn("continue-on-error", step)


if __name__ == "__main__":
    unittest.main()
