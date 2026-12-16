#!/usr/bin/env bash
# Fail when source files exceed the non-blank line cap.
# Uses Python for fast, zero-fork scanning and strict exit-code propagation.
set -euo pipefail

REPO_ROOT="${1:-.}"
if [[ $# -gt 0 ]]; then shift; fi
SCOPE=all
while [[ $# -gt 0 ]]; do
  case "$1" in
    --changed) SCOPE=changed; shift ;;
    --all) SCOPE=all; shift ;;
    *) echo "usage: check-source-lines.sh [REPO_ROOT] [--all|--changed]" >&2; exit 2 ;;
  esac
done
if [[ -n "${REPO_BOOTSTRAP_LINE_SCOPE:-}" ]]; then
  SCOPE="$REPO_BOOTSTRAP_LINE_SCOPE"
fi
case "$SCOPE" in
  all|changed) ;;
  *) echo "error: invalid scope: $SCOPE" >&2; exit 2 ;;
esac

if [[ ! -d "$REPO_ROOT" ]]; then
  echo "error: REPO_ROOT is not a directory: $REPO_ROOT" >&2
  exit 2
fi

cd "$REPO_ROOT"
REPO_BOOTSTRAP_EFFECTIVE_SCOPE="$SCOPE" python3 - <<'PY'
import fnmatch
import os
import stat
import subprocess
import sys

scope = os.environ["REPO_BOOTSTRAP_EFFECTIVE_SCOPE"]
base_ref = os.environ.get("REPO_BOOTSTRAP_LINE_BASE", "").strip()

soft_impl = 400
hard_impl = 800
soft_test = 800
hard_test = 1500

config = ".repo-bootstrap-limits"
exclude_pats: list[str] = []
source_pats: list[str] = []
test_pats: list[str] = []
exception_pats: list[str] = []

if os.path.isfile(config):
    with open(config, "r", encoding="utf-8") as fh:
        config_lines = [raw.strip() for raw in fh]
else:
    config_lines = []

for line in config_lines:
    if not line or line.startswith("#"):
        continue
    if "=" in line and not line.startswith(("exclude ", "source ", "test ", "exception ", "size-exception ", "secret-exception ")):
        key, val = line.split("=", 1)
        key, val = key.strip(), val.strip()
        if key == "soft_impl":
            soft_impl = int(val)
        elif key == "hard_impl":
            hard_impl = int(val)
        elif key == "soft_test":
            soft_test = int(val)
        elif key == "hard_test":
            hard_test = int(val)
        elif key in {"warn_bytes", "fail_bytes"}:
            continue
        else:
            print(f"WARN: ignoring unrecognized {config} line: {line}")
    elif " " in line:
        cmd, rest = line.split(" ", 1)
        rest = rest.strip()
        if cmd == "exclude":
            exclude_pats.append(rest)
        elif cmd == "source":
            source_pats.append(rest)
        elif cmd == "test":
            test_pats.append(rest)
        elif cmd == "exception":
            exception_pats.append(rest)
        elif cmd in {"size-exception", "secret-exception"}:
            continue
        else:
            print(f"WARN: ignoring unrecognized {config} line: {line}")
    else:
        print(f"WARN: ignoring unrecognized {config} line: {line}")

print(
    f"== Source line check in {os.getcwd()} "
    f"(scope={scope}; impl soft {soft_impl} / hard {hard_impl}; test soft {soft_test} / hard {hard_test}) =="
)
if os.path.isfile(config):
    print(f"NOTE: reading {config}")


def git_ref_exists(ref: str) -> bool:
    return (
        subprocess.run(
            ["git", "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        ).returncode
        == 0
    )


if scope == "changed":
    if not base_ref or set(base_ref) == {"0"}:
        if git_ref_exists("origin/main") and subprocess.check_output(["git", "rev-parse", "origin/main"]).strip() != subprocess.check_output(["git", "rev-parse", "HEAD"]).strip():
            base_ref = "origin/main"
        elif git_ref_exists("main") and subprocess.check_output(["git", "rev-parse", "main"]).strip() != subprocess.check_output(["git", "rev-parse", "HEAD"]).strip():
            base_ref = "main"
        elif git_ref_exists("HEAD^1"):
            base_ref = "HEAD^1"
        else:
            print("error: --changed requires REPO_BOOTSTRAP_LINE_BASE or a valid base commit", file=sys.stderr)
            sys.exit(2)
    elif not git_ref_exists(base_ref):
        print(f"error: --changed base ref does not exist locally: {base_ref}", file=sys.stderr)
        sys.exit(2)
    proc = subprocess.run(
        ["git", "diff", "--name-only", "--diff-filter=ACMR", "-z", f"{base_ref}...HEAD"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    if proc.returncode != 0:
        # Fallback to two-dot diff when shallow history lacks merge-base
        proc = subprocess.run(
            ["git", "diff", "--name-only", "--diff-filter=ACMR", "-z", base_ref, "HEAD"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        if proc.returncode != 0:
            sys.stderr.write(proc.stderr.decode("utf-8", errors="replace"))
            sys.exit(2)
    raw_files = proc.stdout
else:
    proc = subprocess.run(["git", "ls-files", "-z"], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if proc.returncode != 0:
        print("error: not a git work tree; pass a git repository", file=sys.stderr)
        sys.exit(2)
    raw_files = proc.stdout

files = [p.decode("utf-8", errors="surrogateescape") for p in raw_files.split(b"\0") if p]

SKIP_DIR_SEGMENTS = {".git", ".repo-bootstrap-backup", "vendor", "node_modules", "dist", "build", "target", ".venv", "out"}
EXCLUDED_EXACT = {
    "go.mod", "go.sum", "go.work", "go.work.sum",
    "package.json", "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "pnpm-lock.yml",
    "bun.lock", "bun.lockb", "npm-shrinkwrap.json",
    "Cargo.toml", "Cargo.lock",
    "pyproject.toml", "poetry.lock", "Pipfile", "Pipfile.lock", "constraints.txt", "setup.cfg", "uv.lock", "pdm.lock",
    "jsconfig.json", ".env.example", ".env.sample", ".env.template",
    ".gitignore", ".gitattributes", ".editorconfig", ".dockerignore", ".npmrc", ".nvmrc",
    "LICENSE", "NOTICE", "CODEOWNERS", "catalog.yaml", "catalog.yml",
}
EXCLUDED_SUFFIXES = (
    ".md", ".mdx", ".markdown", ".rst", ".adoc",
    ".yml", ".yaml", ".toml", ".ini", ".cfg", ".conf", ".properties",
    ".env.example", ".lock", ".lockb",
    ".pb.go", ".gen.go", ".gen.ts", ".generated.go", ".generated.ts",
    ".min.js", ".min.css", ".d.ts",
)
SOURCE_EXTS = {
    ".go", ".rs", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
    ".py", ".pyi", ".c", ".h", ".cpp", ".cc", ".cxx", ".hpp",
    ".java", ".kt", ".kts", ".swift", ".cs", ".rb", ".php",
    ".scala", ".lua", ".sh", ".bash", ".zsh", ".vue", ".svelte", ".astro",
}
TEST_SUFFIXES = (
    "_test.go", "_test.rs",
    ".test.ts", ".test.tsx", ".test.js", ".test.jsx", ".test.mjs", ".test.cjs",
    ".spec.ts", ".spec.tsx", ".spec.js", ".spec.jsx", ".spec.mjs",
    "_test.py", "_spec.rb", "_test.rb",
)
TEST_DIRS = {"tests", "test", "__tests__", "spec"}


def in_list(path: str, base: str, pats: list[str]) -> bool:
    for pat in pats:
        if fnmatch.fnmatchcase(path, pat) or fnmatch.fnmatchcase(base, pat) or path.startswith(pat + "/"):
            return True
    return False


def is_default_excluded(base: str) -> bool:
    if base in EXCLUDED_EXACT or base.endswith(EXCLUDED_SUFFIXES):
        return True
    if base.startswith(("LICENSE.", "requirements", "tsconfig", "eslint.config.", "prettier.config.", ".eslintrc", ".prettierrc")):
        return True
    return False


def is_default_test(path: str, base: str) -> bool:
    if base.endswith(TEST_SUFFIXES) or (base.startswith("test_") and base.endswith(".py")):
        return True
    parts = path.split("/")[:-1]
    return any(seg in TEST_DIRS for seg in parts)


warns = 0
fails = 0
checked = 0

for path in files:
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        continue
    if not stat.S_ISREG(st.st_mode) or stat.S_ISLNK(st.st_mode):
        continue
    parts = path.split("/")
    if any(seg in SKIP_DIR_SEGMENTS for seg in parts[:-1]):
        continue
    base = parts[-1]
    if in_list(path, base, exception_pats):
        print(f"EXCEPTION (line cap skipped): {path}")
        continue
    if in_list(path, base, exclude_pats):
        continue

    treat_source = in_list(path, base, source_pats)
    treat_test = in_list(path, base, test_pats)
    if treat_test:
        treat_source = True
    if not treat_source:
        if is_default_excluded(base):
            continue
        _, ext = os.path.splitext(base)
        if ext.lower() in SOURCE_EXTS:
            treat_source = True
        else:
            continue
    if not treat_test and is_default_test(path, base):
        treat_test = True

    try:
        with open(path, "rb") as fh:
            data = fh.read()
    except OSError:
        continue
    if b"\0" in data[:8192]:
        continue
    lines = sum(1 for raw in data.splitlines() if raw.strip())
    if lines == 0:
        continue

    checked += 1
    soft, hard, kind = (soft_test, hard_test, "test") if treat_test else (soft_impl, hard_impl, "impl")
    if lines > hard:
        print(f"FAIL: {lines} non-blank lines ({kind} hard {hard})  {path}")
        fails += 1
    elif lines > soft:
        print(f"WARN: {lines} non-blank lines ({kind} soft {soft})  {path}")
        warns += 1

print()
print(f"Checked {checked} source file(s); {warns} warning(s), {fails} failure(s).")
if fails > 0:
    print(
        f"RESULT: source line hard cap exceeded. Split by use-case or responsibility, "
        f"or record a documented exception in {config}."
    )
    sys.exit(1)
print("RESULT: no source file over the hard non-blank line cap.")
PY
