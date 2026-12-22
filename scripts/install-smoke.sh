#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_BASE="$(mktemp -d /tmp/pios-install-smoke-XXXXXX)"
cleanup() {
  chmod -R u+w "$TMP_BASE" 2>/dev/null || true
  rm -rf "$TMP_BASE"
}
trap cleanup EXIT

AGENT_DIR="$TMP_BASE/agent"
CLAUDE_DIR="$TMP_BASE/claude"
mkdir -p "$AGENT_DIR"

bun "$ROOT/scripts/seed-claude-fixture.ts" "$CLAUDE_DIR" >/dev/null

PI_CODING_AGENT_DIR="$AGENT_DIR" LIFEOS_INSTALL="$CLAUDE_DIR" pi install "$ROOT"
PI_CODING_AGENT_DIR="$AGENT_DIR" LIFEOS_INSTALL="$CLAUDE_DIR" pi list | grep -q "$ROOT"
PI_CODING_AGENT_DIR="$AGENT_DIR" LIFEOS_INSTALL="$CLAUDE_DIR" bun "$ROOT/bin/pios.ts" --doctor --fixture "$CLAUDE_DIR"

echo "install-smoke: ok"
