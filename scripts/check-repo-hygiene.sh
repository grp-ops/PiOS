#!/usr/bin/env bash
# Verifies piOS orphan git root, MIT LICENSE, and third-party NOTICE (ISC-1).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

test -f LICENSE
grep -q "MIT License" LICENSE
test -f NOTICE
grep -q "pi-polish" NOTICE

# Verify repository has a single clean orphan root
if git rev-parse --verify HEAD >/dev/null 2>&1; then
  ROOTS="$(git rev-list --max-parents=0 HEAD | wc -l | tr -d ' ')"
  test "$ROOTS" -eq 1
fi

echo "repo-hygiene: ok"
