#!/usr/bin/env bash
set -euo pipefail

# =============================================================================
# e2e-start-world.sh - Start the World's queue workers in an upstream workbench
#
# Usage:
#   ./scripts/e2e-start-world.sh <path-to-workbench-app>
#
# The Turso, MongoDB and Redis Worlds only consume queue messages once
# `world.start()` has run, and neither the Workflow runtime nor the upstream
# Next.js workbench calls it. Without this, every run the e2e suite starts
# stays `pending`. This appends the call to the app's `instrumentation.ts`,
# the place an app using one of these Worlds would make it. Run it after
# resolving symlinks, so a symlinked instrumentation file is not edited
# through its link.
# =============================================================================

APP_DIR="${1:?usage: $0 <path-to-workbench-app>}"
FILE="$APP_DIR/instrumentation.ts"
MARKER="workflow-worlds e2e: start the World"

if [[ -f "$FILE" ]] && grep -q "$MARKER" "$FILE"; then
  echo "[e2e] $FILE already starts the World"
  exit 0
fi

cat >> "$FILE" <<'EOF'

// workflow-worlds e2e: start the World's queue workers. getWorld() resolves
// to the World configured by WORKFLOW_TARGET_WORLD.
if (process.env.NEXT_RUNTIME === 'nodejs') {
  import('workflow/runtime').then(async ({ getWorld }) => {
    const world = await getWorld();
    await world.start?.();
  });
}
EOF

echo "[e2e] Appended a World start to $FILE"
