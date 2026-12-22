#!/usr/bin/env bash
# Harness teardown: removes transient launch files while preserving .harness/evidence.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
rm -f "$ROOT/.harness/launch.pid"
chmod -R u+w "$ROOT/.harness/claude-fixture" 2>/dev/null || true
rm -rf "$ROOT/.harness/claude-fixture" "$ROOT/.harness/agent"
echo "harness-teardown: ok"
