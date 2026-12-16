#!/usr/bin/env bash
# Warn when a tracked file exceeds 1 MiB; fail over 5 MiB.
# Reads size-exception entries from .repo-bootstrap-limits.
set -euo pipefail

REPO_ROOT="${1:-.}"
if [[ ! -d "$REPO_ROOT" ]]; then
  echo "error: REPO_ROOT is not a directory: $REPO_ROOT" >&2
  exit 2
fi

cd "$REPO_ROOT"
python3 - <<'PY'
import fnmatch
import os
import stat
import subprocess
import sys

config = ".repo-bootstrap-limits"
warn_bytes = 1024 * 1024
fail_bytes = 5 * 1024 * 1024
exceptions: list[str] = []

if os.path.isfile(config):
    print(f"NOTE: reading {config}")
    with open(config, "r", encoding="utf-8") as fh:
        for raw in fh:
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("warn_bytes="):
                warn_bytes = int(line.split("=", 1)[1])
            elif line.startswith("fail_bytes="):
                fail_bytes = int(line.split("=", 1)[1])
            elif line.startswith("size-exception "):
                exceptions.append(line.split(" ", 1)[1].strip())

print(f"== Repo size check in {os.getcwd()} (warn > {warn_bytes} bytes / fail > {fail_bytes} bytes) ==")

def matches_exception(path: str) -> bool:
    base = os.path.basename(path)
    for pat in exceptions:
        if fnmatch.fnmatchcase(path, pat) or fnmatch.fnmatchcase(base, pat) or path.startswith(pat + "/"):
            return True
    return False

out = subprocess.check_output(["git", "ls-files", "-z"])
files = [p.decode("utf-8", errors="surrogateescape") for p in out.split(b"\0") if p]

warns = 0
fails = 0
for path in files:
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        continue
    if not stat.S_ISREG(st.st_mode) or stat.S_ISLNK(st.st_mode):
        continue
    if matches_exception(path):
        print(f"EXCEPTION (size cap skipped): {path}")
        continue
    size = st.st_size
    if size > fail_bytes:
        print(f"FAIL: {size / 1024 / 1024:.2f}MB  {path}")
        fails += 1
    elif size > warn_bytes:
        print(f"WARN: {size / 1024 / 1024:.2f}MB  {path}")
        warns += 1

print()
if fails > 0:
    print(f"RESULT: {fails} file(s) over the 5MB hard cap, {warns} file(s) over the 1MB warning. Use Git LFS, external artifacts, or a documented size-exception in {config}.")
    sys.exit(1)
if warns > 0:
    print(f"RESULT: no file over the 5MB hard cap; {warns} file(s) over the 1MB warning.")
    sys.exit(0)
print("RESULT: no tracked/scanned files over the 1MB warning threshold.")
PY
