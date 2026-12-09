#!/usr/bin/env bash
# Optional: install the bundled skills user-wide (~/.claude/skills) so they also
# work in your normal Claude Code sessions. The app itself does NOT need this —
# it loads them straight from ./claude-plugin on every review.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
DEST="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills"
mkdir -p "$DEST"
for dir in "$HERE"/claude-plugin/skills/*/; do
  name="$(basename "$dir")"
  mkdir -p "$DEST/$name"
  rsync -a --exclude=agents "$dir" "$DEST/$name/"
  echo "  ✓ $name"
done
echo "Installed into $DEST. Restart Claude Code and run /skills to confirm."
