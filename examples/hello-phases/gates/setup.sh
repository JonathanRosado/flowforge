#!/usr/bin/env bash
# REMEDIATION: Run 'node scripts/init.mjs <workspace>' from the flowforge plugin root, or cd into the hello-phases dir before running the gate.
set -euo pipefail
test -f PLAN.md
echo "setup gate: PLAN.md present"
