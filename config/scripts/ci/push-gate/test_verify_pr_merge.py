from __future__ import annotations

import os
import tempfile
import unittest
from unittest import mock

import verify_pr_merge as gate

MERGE_SHA = "0c81f3a9041db2ad89799dca8d3a1359b24be7c5"
PR_HEAD_SHA = "6203dbbf8cf6cad5175155db7bd0407fe9d482b3"
REPO = "starcloud530/example-private-repo"


def _commit_payload(
    *,
    email: str = "noreply@github.com",
    verified: bool = True,
    reason: str | None = None,
) -> dict:
    if reason is None:
        reason = "valid" if verified else "unsigned"
    return {
        "sha": MERGE_SHA,
        "commit": {
            "committer": {"name": "GitHub", "email": email},
            "verification": {"verified": verified, "reason": reason},
        },
    }


def _pr_payload(
    *,
    number: int = 52,
    merged_at: str | None = "2026-11-28T18:28:35Z",
    merge_commit_sha: str = MERGE_SHA,
    base_ref: str = "main",
    head_sha: str = PR_HEAD_SHA,
) -> dict:
    return {
        "number": number,
        "merged_at": merged_at,
        "merge_commit_sha": merge_commit_sha,
        "base": {"ref": base_ref},
        "head": {"sha": head_sha},
    }


def _checks_payload(
    conclusions: list[tuple[str, str | None]],
    *,
    total_count: int | None = None,
) -> dict:
    return {
        "total_count": len(conclusions) if total_count is None else total_count,
        "check_runs": [
            {"name": f"job-{idx}", "status": status, "conclusion": conclusion}
            for idx, (status, conclusion) in enumerate(conclusions)
        ],
    }


def _fake_fetcher(routes: dict[str, object]):
    def fetch(path: str):
        if path not in routes:
            raise KeyError(f"unexpected path: {path}")
        val = routes[path]
        if isinstance(val, Exception):
            raise val
        return val

    return fetch


class VerifyPRMergeTest(unittest.TestCase):
    def test_verified_green_pr_merge_skips_duplicate_ci(self) -> None:
        fetcher = _fake_fetcher(
            {
                f"/repos/{REPO}/commits/{MERGE_SHA}": _commit_payload(),
                f"/repos/{REPO}/commits/{MERGE_SHA}/pulls?per_page=100": [_pr_payload()],
                f"/repos/{REPO}/commits/{PR_HEAD_SHA}/check-runs?per_page=100&page=1": _checks_payload(
                    [("completed", "success"), ("completed", "skipped")]
                ),
            }
        )
        run_ci, reason = gate.decide_should_run_ci(REPO, MERGE_SHA, "main", fetcher)
        self.assertFalse(run_ci)
        self.assertEqual(reason, "verified_merged_pr:#52")

    def test_spoofed_noreply_committer_without_github_signature_runs_ci(self) -> None:
        fetcher = _fake_fetcher(
            {
                f"/repos/{REPO}/commits/{MERGE_SHA}": _commit_payload(
                    email="noreply@github.com", verified=False
                ),
            }
        )
        run_ci, reason = gate.decide_should_run_ci(REPO, MERGE_SHA, "main", fetcher)
        self.assertTrue(run_ci)
        self.assertEqual(reason, "unverified_or_non_github_committer")

    def test_verified_true_but_reason_not_valid_runs_ci(self) -> None:
        fetcher = _fake_fetcher(
            {
                f"/repos/{REPO}/commits/{MERGE_SHA}": _commit_payload(
                    verified=True, reason="unsigned"
                ),
            }
        )
        run_ci, reason = gate.decide_should_run_ci(REPO, MERGE_SHA, "main", fetcher)
        self.assertTrue(run_ci)
        self.assertEqual(reason, "unverified_or_non_github_committer")

    def test_direct_web_edit_signed_by_github_without_pr_runs_ci(self) -> None:
        fetcher = _fake_fetcher(
            {
                f"/repos/{REPO}/commits/{MERGE_SHA}": _commit_payload(verified=True),
                f"/repos/{REPO}/commits/{MERGE_SHA}/pulls?per_page=100": [],
            }
        )
        run_ci, reason = gate.decide_should_run_ci(REPO, MERGE_SHA, "main", fetcher)
        self.assertTrue(run_ci)
        self.assertEqual(reason, "no_matching_merged_pr")

    def test_pr_merged_into_other_branch_fast_forwarded_to_main_runs_ci(self) -> None:
        fetcher = _fake_fetcher(
            {
                f"/repos/{REPO}/commits/{MERGE_SHA}": _commit_payload(),
                f"/repos/{REPO}/commits/{MERGE_SHA}/pulls?per_page=100": [
                    _pr_payload(base_ref="develop")
                ],
            }
        )
        run_ci, reason = gate.decide_should_run_ci(REPO, MERGE_SHA, "main", fetcher)
        self.assertTrue(run_ci)
        self.assertEqual(reason, "no_matching_merged_pr")

    def test_pr_merged_with_failing_or_pending_checks_runs_ci(self) -> None:
        for bad_checks in (
            [("completed", "success"), ("completed", "failure")],
            [("completed", "success"), ("in_progress", None)],
            [("completed", "skipped")],
            [],
        ):
            with self.subTest(bad_checks=bad_checks):
                fetcher = _fake_fetcher(
                    {
                        f"/repos/{REPO}/commits/{MERGE_SHA}": _commit_payload(),
                        f"/repos/{REPO}/commits/{MERGE_SHA}/pulls?per_page=100": [_pr_payload()],
                        f"/repos/{REPO}/commits/{PR_HEAD_SHA}/check-runs?per_page=100&page=1": _checks_payload(
                            bad_checks
                        ),
                    }
                )
                run_ci, reason = gate.decide_should_run_ci(REPO, MERGE_SHA, "main", fetcher)
                self.assertTrue(run_ci)
                self.assertEqual(reason, "pr_head_checks_not_green")

    def test_later_page_failure_is_not_missed(self) -> None:
        page1 = _checks_payload(
            [("completed", "success")] * 100,
            total_count=101,
        )
        page2 = {
            "total_count": 101,
            "check_runs": [
                {"name": "job-late", "status": "completed", "conclusion": "failure"}
            ],
        }
        fetcher = _fake_fetcher(
            {
                f"/repos/{REPO}/commits/{MERGE_SHA}": _commit_payload(),
                f"/repos/{REPO}/commits/{MERGE_SHA}/pulls?per_page=100": [_pr_payload()],
                f"/repos/{REPO}/commits/{PR_HEAD_SHA}/check-runs?per_page=100&page=1": page1,
                f"/repos/{REPO}/commits/{PR_HEAD_SHA}/check-runs?per_page=100&page=2": page2,
            }
        )
        run_ci, reason = gate.decide_should_run_ci(REPO, MERGE_SHA, "main", fetcher)
        self.assertTrue(run_ci)
        self.assertEqual(reason, "pr_head_checks_not_green")

    def test_incomplete_check_run_pages_fail_safe(self) -> None:
        fetcher = _fake_fetcher(
            {
                f"/repos/{REPO}/commits/{MERGE_SHA}": _commit_payload(),
                f"/repos/{REPO}/commits/{MERGE_SHA}/pulls?per_page=100": [_pr_payload()],
                f"/repos/{REPO}/commits/{PR_HEAD_SHA}/check-runs?per_page=100&page=1": _checks_payload(
                    [("completed", "success")],
                    total_count=2,
                ),
            }
        )
        run_ci, reason = gate.decide_should_run_ci(REPO, MERGE_SHA, "main", fetcher)
        self.assertTrue(run_ci)
        self.assertEqual(reason, "incomplete_check_runs")

    def test_api_failure_fails_safe_to_running_ci(self) -> None:
        fetcher = _fake_fetcher(
            {
                f"/repos/{REPO}/commits/{MERGE_SHA}": TimeoutError("boom"),
            }
        )
        run_ci, reason = gate.decide_should_run_ci(REPO, MERGE_SHA, "main", fetcher)
        self.assertTrue(run_ci)
        self.assertEqual(reason, "commit_lookup_failed:TimeoutError")

    def test_main_writes_github_output_when_token_missing(self) -> None:
        with tempfile.NamedTemporaryFile("r+", encoding="utf-8") as tmp:
            env = {
                "GITHUB_REPOSITORY": REPO,
                "GITHUB_SHA": MERGE_SHA,
                "GITHUB_REF_NAME": "main",
                "GITHUB_TOKEN": "",
                "GITHUB_OUTPUT": tmp.name,
            }
            with mock.patch.dict(os.environ, env, clear=False):
                rc = gate.main()
            self.assertEqual(rc, 0)
            tmp.seek(0)
            lines = tmp.read().splitlines()
            self.assertIn("run_ci=true", lines)
            self.assertIn("reason=missing_github_token", lines)


if __name__ == "__main__":
    unittest.main()
