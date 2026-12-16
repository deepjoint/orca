#!/usr/bin/env bash
# Scan tracked repository files for secret-bearing filenames and obvious secret patterns.
# Full git-history gitleaks runs in .github/workflows/secret-scan.yml; this gate always
# inspects tracked files (`git ls-files -z`) while honoring .repo-bootstrap-limits
# secret-exception entries so untracked local artifacts (node_modules/, out/) are never mis-scanned.
set -euo pipefail

REPO_ROOT="${1:-.}"
if [[ ! -d "$REPO_ROOT" ]]; then
  echo "error: REPO_ROOT is not a directory: $REPO_ROOT" >&2
  exit 2
fi

cd "$REPO_ROOT"
echo "== Secrets & secret-bearing config check in $(pwd) =="

python3 - <<'PY'
import fnmatch
import os
import re
import stat
import subprocess
import sys

config = ".repo-bootstrap-limits"
exceptions: list[str] = []
if os.path.isfile(config):
    with open(config, "r", encoding="utf-8") as fh:
        for raw in fh:
            line = raw.strip()
            if line.startswith("secret-exception "):
                exceptions.append(line.split(" ", 1)[1].strip())


def is_exception(path: str) -> bool:
    base = os.path.basename(path)
    if base in {".env.example", ".env.sample", ".env.template"} or base.endswith(".env.example"):
        return True
    for pat in exceptions:
        if fnmatch.fnmatchcase(path, pat) or path.startswith(pat + "/"):
            return True
    return False


SUSPICIOUS_NAMES = {
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    "credentials.json",
    ".env",
}
SUSPICIOUS_EXTS = (".pem", ".p12", ".pfx", ".key")
PATTERNS = [
    ("AWS_ACCESS_KEY_ID", re.compile(rb"AKIA[0-9A-Z]{16}")),
    ("GitHub_PAT_shape", re.compile(rb"ghp_[A-Za-z0-9]{20,}")),
    ("Slack_token_shape", re.compile(rb"xox[baprs]-[A-Za-z0-9-]{10,}")),
    ("Private_key_header", re.compile(rb"-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----")),
]
TEST_SUFFIXES = (".test.ts", ".test.tsx", ".test.js", ".test.mjs", ".spec.ts")

out = subprocess.check_output(["git", "ls-files", "-z"])
files = [p.decode("utf-8", errors="surrogateescape") for p in out.split(b"\0") if p]

findings = 0
for path in files:
    if is_exception(path):
        continue
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        continue
    if not stat.S_ISREG(st.st_mode) or stat.S_ISLNK(st.st_mode):
        continue
    base = os.path.basename(path)
    if (
        base in SUSPICIOUS_NAMES
        or (base.startswith("service-account") and base.endswith(".json"))
        or base.startswith(".env.")
        or base.endswith(SUSPICIOUS_EXTS)
    ):
        print(f"SUSPICIOUS FILE: {path}")
        findings += 1
        continue
    if path.endswith(TEST_SUFFIXES) or "/fixtures/" in path or "/__fixtures__/" in path:
        continue
    if st.st_size > 2 * 1024 * 1024:
        continue
    try:
        with open(path, "rb") as fh:
            data = fh.read()
    except OSError:
        continue
    for label, regex in PATTERNS:
        if regex.search(data):
            print(f"POSSIBLE SECRET ({label}): {path}")
            findings += 1

print()
if findings > 0:
    print(f"RESULT: {findings} possible issue(s). Review paths above; values were not printed.")
    sys.exit(1)
print("RESULT: tracked-file scan found no secret-bearing configs or obvious secret patterns.")
PY

if command -v gitleaks >/dev/null 2>&1 && [[ -n "${REPO_BOOTSTRAP_LINE_BASE:-}" ]] && [[ ! "${REPO_BOOTSTRAP_LINE_BASE}" =~ ^0+$ ]]; then
  if git rev-parse --verify --quiet "${REPO_BOOTSTRAP_LINE_BASE}^{commit}" >/dev/null; then
    echo "Running gitleaks commit-range scan (${REPO_BOOTSTRAP_LINE_BASE}..HEAD)..."
    cfg_args=()
    if [[ -f cloud/.gitleaks.toml ]]; then
      cfg_args=(--config cloud/.gitleaks.toml)
    fi
    gitleaks git --no-banner --redact "${cfg_args[@]}" --log-opts="${REPO_BOOTSTRAP_LINE_BASE}..HEAD"
  fi
fi
