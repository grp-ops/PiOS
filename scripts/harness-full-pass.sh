#!/usr/bin/env bash
# Full project harness pass: launch, ready/doctor, drive, teardown, and verify retained evidence (ISC-7).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

bash scripts/harness-launch.sh
bun bin/pios.ts --doctor --fixture ./.harness/claude-fixture >/dev/null
bash scripts/harness-drive.sh
bash scripts/harness-teardown.sh

test -s ./.harness/evidence/doctor.json
test -s ./.harness/evidence/leak-scan.txt
test -s ./.harness/evidence/install-smoke.txt

echo "harness-full-pass: ok"
