#!/usr/bin/env bash
# REMEDIATION: A verifier file crossed a category boundary. Remove the offending `import`/`export`. Rules:
# - training-time/*.mjs cannot reach into ../inference-time/ or ../without-groundtruth/
# - inference-time/*.mjs cannot reach into ../training-time/ (would leak ground truth at inference — the crown-jewel invariant)
# - without-groundtruth/*.mjs cannot reach into ../training-time/
# If you need shared helpers across categories, put them in a neutral location (e.g. a `verifiers/_shared/` module with no category semantics) rather than bridging siblings.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" &>/dev/null && pwd)"
ROOT="$(cd -- "${SCRIPT_DIR}/.." &>/dev/null && pwd)"
exec "${ROOT}/scripts/check-verifier-boundaries.sh"
