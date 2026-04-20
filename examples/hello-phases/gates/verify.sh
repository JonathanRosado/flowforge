#!/usr/bin/env bash
# REMEDIATION: Ensure artifacts/hello.txt contains 'hello'. The verifier clamps anything else to 0.0, which fails this gate.
set -euo pipefail
test -f artifacts/hello.txt
score=$(node verifiers/without-groundtruth/hello.mjs score "$(cat artifacts/hello.txt)")
echo "verify gate: scored artifact at ${score}"
# Bash string comparison — the verifier prints exactly "1.0" on a perfect match.
test "$score" = "1.0"
