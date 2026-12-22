#!/usr/bin/env bash
# Harness launch: seeds stock fixture and prepares isolated evidence directory.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mkdir -p "$ROOT/.harness/evidence" "$ROOT/.harness/agent"
bun "$ROOT/scripts/seed-claude-fixture.ts" "$ROOT/.harness/claude-fixture" >/dev/null
echo "$$" >"$ROOT/.harness/launch.pid"
echo "harness-launch: ready"
