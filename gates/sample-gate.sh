#!/usr/bin/env bash
# REMEDIATION: Ensure you are running the gate from the flowforge workspace root. Missing PLAN.md means the project wasn't initialized.
set -euo pipefail
test -f PLAN.md
