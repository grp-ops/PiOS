#!/usr/bin/env bash
# Runs typecheck and tests in a clean temporary HOME without optional host tools (ISC-8).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_HOME="$(mktemp -d /tmp/pios-clean-home-XXXXXX)"
TMP_BIN="$(mktemp -d /tmp/pios-clean-bin-XXXXXX)"
cleanup() {
  rm -rf "$TMP_HOME" "$TMP_BIN"
}
trap cleanup EXIT

# Build a clean PATH containing standard POSIX tools, bun, node, and git only.
for cmd in bash sh env cat ls cp mv rm mkdir mktemp chmod grep rg fd git bun bunx node dirname basename realpath tr wc head tail sed awk touch; do
  if p="$(command -v "$cmd" 2>/dev/null)"; then
    ln -sfn "$p" "$TMP_BIN/$cmd"
  fi
done

cd "$ROOT"
mkdir -p "$TMP_HOME/.pi/agent"
cp "$ROOT/cloak.json" "$TMP_HOME/.pi/agent/cloak.json"
bun "$ROOT/scripts/seed-claude-fixture.ts" "$TMP_HOME/.claude" >/dev/null

env -i HOME="$TMP_HOME" PATH="$TMP_BIN" LANG="C.UTF-8" TERM="xterm-256color" USER="pios-test" TMPDIR="/tmp" \
  bunx tsc -p tsconfig.json --noEmit --pretty false

env -i HOME="$TMP_HOME" PATH="$TMP_BIN" LANG="C.UTF-8" TERM="xterm-256color" USER="pios-test" TMPDIR="/tmp" \
  bun test ./test/*.test.ts \
    extensions/lifeos/test/skill.test.ts \
    extensions/lifeos/test/secret-write.test.ts \
    extensions/lifeos/test/compaction.test.ts \
    extensions/lifeos/test/startup-greeting.test.ts \
    extensions/lifeos/test/voice-config.test.ts \
    extensions/lifeos/test/event-bus.test.ts \
    extensions/lifeos/test/prompt-plane.test.ts \
    extensions/lifeos/test/settle-gates.test.ts \
    extensions/lifeos/test/short-replies.test.ts \
    extensions/subagents/tests/portable-backend.test.ts \
    extensions/RichFormat/test/richformat.test.ts \
    extensions/ask/tests/ \
    extensions/cell/tests/ \
    extensions/web-access/tests/

echo "clean-env-test: ok"
