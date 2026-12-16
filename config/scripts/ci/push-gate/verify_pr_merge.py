#!/usr/bin/env python3
"""Decide whether a push to the default branch still needs full CI.

For private repositories only. Public repositories should keep running the
same tests on pull_request and on push to the default branch.

Full CI can be skipped on `push` ONLY when all three server-side invariants hold:
1. GitHub verified the commit's Web-Flow signature (`verified=true`,
   `reason=valid`, and `committer.email == noreply@github.com`). A local
   `GIT_COMMITTER_EMAIL` spoof cannot produce that signature.
2. GitHub's pull-request database records a merged PR targeting the pushed
   branch whose `merge_commit_sha` equals the pushed `GITHUB_SHA` (blocks
   direct web UI edits and cross-branch fast-forwards).
3. That PR's `head.sha` already completed check-runs with at least one
   `success` and no failing or incomplete conclusions (blocks admin merges
   of a red PR). Check-run pages are walked until `total_count` is reached;
   an incomplete list fails safe to running CI.

This gate only decides whether to skip duplicate tests. It is not branch
protection, and it does not prove the PR branch was up to date with the
default branch. Any API error or ambiguity fails safe to `run_ci=true`
with exit code 0 so downstream jobs run.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable

GITHUB_NOREPLY_EMAIL = "noreply@github.com"
ALLOWED_CONCLUSIONS = frozenset({"success", "skipped", "neutral"})
CHECK_RUNS_PAGE_SIZE = 100
CHECK_RUNS_PAGE_LIMIT = 20

JsonFetcher = Callable[[str], Any]


def make_github_fetcher(api_url: str, token: str, timeout: float = 10.0) -> JsonFetcher:
    base = api_url.rstrip("/")

    def fetch(path: str) -> Any:
        url = f"{base}{path}"
        req = urllib.request.Request(
            url,
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": f"Bearer {token}",
                "X-GitHub-Api-Version": "2022-11-28",
                "User-Agent": "repo-bootstrap-push-gate",
            },
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))

    return fetch


def _checks_all_green(check_runs_payload: Any) -> bool:
    if not isinstance(check_runs_payload, dict):
        return False
    runs = check_runs_payload.get("check_runs")
    if not isinstance(runs, list) or not runs:
        return False
    has_success = False
    for run in runs:
        if not isinstance(run, dict):
            return False
        if run.get("status") != "completed":
            return False
        conclusion = run.get("conclusion")
        if conclusion not in ALLOWED_CONCLUSIONS:
            return False
        if conclusion == "success":
            has_success = True
    return has_success


def fetch_all_check_runs(
    fetch_json: JsonFetcher,
    encoded_repo: str,
    encoded_head_sha: str,
) -> dict[str, Any] | None:
    """Return every check-run, or None if the list is incomplete or invalid."""
    collected: list[Any] = []
    total_count: int | None = None
    page = 1
    while page <= CHECK_RUNS_PAGE_LIMIT:
        payload = fetch_json(
            f"/repos/{encoded_repo}/commits/{encoded_head_sha}/check-runs"
            f"?per_page={CHECK_RUNS_PAGE_SIZE}&page={page}"
        )
        if not isinstance(payload, dict):
            return None
        if total_count is None:
            raw_total = payload.get("total_count")
            if not isinstance(raw_total, int) or raw_total < 0:
                return None
            total_count = raw_total
        runs = payload.get("check_runs")
        if not isinstance(runs, list):
            return None
        collected.extend(runs)
        if len(collected) >= total_count or len(runs) < CHECK_RUNS_PAGE_SIZE:
            break
        page += 1
    else:
        return None
    if total_count is None or len(collected) != total_count:
        return None
    return {"total_count": total_count, "check_runs": collected}


def decide_should_run_ci(
    repo: str,
    sha: str,
    branch: str,
    fetch_json: JsonFetcher,
) -> tuple[bool, str]:
    """Return (run_ci, reason). `run_ci=False` means safe to skip duplicate CI."""
    if not repo or "/" not in repo or not sha or not branch:
        return True, "missing_context"

    encoded_repo = "/".join(urllib.parse.quote(part, safe="") for part in repo.split("/", 1))
    encoded_sha = urllib.parse.quote(sha, safe="")

    try:
        commit_data = fetch_json(f"/repos/{encoded_repo}/commits/{encoded_sha}")
    except Exception as exc:  # noqa: BLE001 — fail safe to running CI
        return True, f"commit_lookup_failed:{type(exc).__name__}"

    commit_obj = commit_data.get("commit") if isinstance(commit_data, dict) else None
    if not isinstance(commit_obj, dict):
        return True, "invalid_commit_payload"

    committer = commit_obj.get("committer") or {}
    verification = commit_obj.get("verification") or {}
    if (
        not isinstance(committer, dict)
        or not isinstance(verification, dict)
        or committer.get("email") != GITHUB_NOREPLY_EMAIL
        or verification.get("verified") is not True
        or verification.get("reason") != "valid"
    ):
        return True, "unverified_or_non_github_committer"

    try:
        pulls = fetch_json(f"/repos/{encoded_repo}/commits/{encoded_sha}/pulls?per_page=100")
    except Exception as exc:  # noqa: BLE001
        return True, f"pulls_lookup_failed:{type(exc).__name__}"

    if not isinstance(pulls, list):
        return True, "invalid_pulls_payload"

    matching_prs = [
        pr
        for pr in pulls
        if isinstance(pr, dict)
        and pr.get("merged_at")
        and pr.get("merge_commit_sha") == sha
        and isinstance(pr.get("base"), dict)
        and pr["base"].get("ref") == branch
        and isinstance(pr.get("head"), dict)
        and pr["head"].get("sha")
        and pr["head"].get("sha") != sha
    ]
    if not matching_prs:
        return True, "no_matching_merged_pr"

    for pr in matching_prs:
        head_sha = urllib.parse.quote(str(pr["head"]["sha"]), safe="")
        try:
            checks = fetch_all_check_runs(fetch_json, encoded_repo, head_sha)
        except Exception as exc:  # noqa: BLE001
            return True, f"checks_lookup_failed:{type(exc).__name__}"
        if checks is None:
            return True, "incomplete_check_runs"
        if _checks_all_green(checks):
            return False, f"verified_merged_pr:#{pr.get('number')}"

    return True, "pr_head_checks_not_green"


def main() -> int:
    repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    sha = os.environ.get("GITHUB_SHA", "").strip()
    branch = os.environ.get("GITHUB_REF_NAME", "").strip()
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    api_url = os.environ.get("GITHUB_API_URL", "https://api.github.com").strip()

    if not token:
        run_ci, reason = True, "missing_github_token"
    else:
        fetcher = make_github_fetcher(api_url=api_url, token=token)
        run_ci, reason = decide_should_run_ci(repo, sha, branch, fetcher)

    flag = "true" if run_ci else "false"
    print(f"push-gate decision: run_ci={flag} reason={reason} sha={sha} branch={branch}")

    output_path = os.environ.get("GITHUB_OUTPUT", "").strip()
    if output_path:
        with open(output_path, "a", encoding="utf-8") as fh:
            fh.write(f"run_ci={flag}\n")
            fh.write(f"reason={reason}\n")

    return 0


if __name__ == "__main__":
    sys.exit(main())
