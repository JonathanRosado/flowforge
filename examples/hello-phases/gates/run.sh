#!/usr/bin/env bash
# REMEDIATION: Create the artifact with 'mkdir -p artifacts && echo hello > artifacts/hello.txt'. The Ralph loop will do this for you on convergence.
set -euo pipefail
test -f artifacts/hello.txt
grep -q hello artifacts/hello.txt
echo "run gate: artifacts/hello.txt present and contains 'hello'"
