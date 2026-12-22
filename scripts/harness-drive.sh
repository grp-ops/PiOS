#!/usr/bin/env bash
# Harness drive: runs doctor, package install smoke, and leak scan, recording evidence.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EV="$ROOT/.harness/evidence"
mkdir -p "$EV"

PI_CODING_AGENT_DIR="$ROOT/.harness/agent" LIFEOS_INSTALL="$ROOT/.harness/claude-fixture" \
  bun "$ROOT/bin/pios.ts" --doctor --fixture "$ROOT/.harness/claude-fixture" --json >"$EV/doctor.json"

bun "$ROOT/scripts/leak-scan.ts" --root "$ROOT" >"$EV/leak-scan.txt"
bash "$ROOT/scripts/install-smoke.sh" >"$EV/install-smoke.txt"

echo "harness-drive: ok"
