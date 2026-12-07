#!/usr/bin/env bash
set -euo pipefail

# =============================================================================
# e2e-enable-retention.sh - Run the upstream retention e2e test on these Worlds
#
# Usage:
#   ./scripts/e2e-enable-retention.sh <path-to-upstream-checkout>
#
# Upstream gates its `retention` describe on WORKFLOW_VERCEL_ENV, because the
# Local and Postgres Worlds cover retention in their own package tests. These
# Worlds implement `experimental_retention: 0` and want the e2e coverage, but
# setting WORKFLOW_VERCEL_ENV would switch the test process to the Vercel
# World. This drops only that condition from the one describe, and fails if
# upstream changed the gate, so a silent skip cannot come back unnoticed.
# =============================================================================

UPSTREAM_DIR="${1:?usage: $0 <path-to-upstream-checkout>}"
FILE="$UPSTREAM_DIR/packages/core/e2e/e2e.test.ts"

node - "$FILE" <<'EOF'
const fs = require('node:fs');
const file = process.argv[2];
const source = fs.readFileSync(file, 'utf8');
const gate = /describe\.skipIf\(!process\.env\.WORKFLOW_VERCEL_ENV \|\| !isJsApp\(\)\)\(\s*'retention',/g;
const matches = source.match(gate) ?? [];
if (matches.length !== 1) {
  if (/describe\.skipIf\(!isJsApp\(\)\)\(\s*'retention',/.test(source)) {
    console.log(`[e2e] ${file} already runs the retention tests`);
    process.exit(0);
  }
  console.error(`[e2e] expected one WORKFLOW_VERCEL_ENV gate on the retention describe in ${file}, found ${matches.length}`);
  process.exit(1);
}
fs.writeFileSync(file, source.replace(gate, "describe.skipIf(!isJsApp())(\n    'retention',"));
console.log(`[e2e] Enabled the retention tests in ${file}`);
EOF
