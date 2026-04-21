---
# This is the fallback template used when you bypass the interview phase
# and hand-author PLAN.md. The recommended path is `/flowforge:interview
# <workspace>`, which drives a conversation and WRITES THIS FILE FOR YOU
# with a machine-verifiable gate on every phase. If you edit this file
# manually, you must also run `node scripts/interview.mjs skip --workspace
# <dir> --reason hand-authored` to log the bypass; otherwise `advance.mjs`
# will refuse the first phase transition.
#
# Flat key: value frontmatter only. Nested YAML is rejected (flowforge explicitly does not support it).
# Supported scalar types: string (quoted or bare), number, boolean (true/false), null.
# Values with colons, URLs, or special characters must be quoted ("..." or '...').
project: my-project
goal: one-line statement of what this phase-graph accomplishes
target_score: 3.0
timeline: 3-4 weeks
---

# <Project Name> — Implementation Plan

Brief prose intro. Flowforge only parses the frontmatter and phase sections below;
anything here is free-form for humans.

---

## Phase A — <phase title>

Describe the phase's scope in a sentence or two. Flowforge's loader reads:
- The `Gate:` line (this is what the next phase waits on)
- The deliverables table or bullet list (what must land on disk)
- The verifier path/command (the machine-check that proves the phase is done)
- Ralph-able column (yes = has a machine-verifiable loop; no = agent-authored one-shot)

**Gate:** one-line description of what must be true to unblock Phase B. The actual
gate is a shell script at `gates/phase-a.sh` that must exit 0; this line is the
human-readable intent.

| Deliverable | File(s) | Ralph-able? | Verifier |
|---|---|---|---|
| First artifact the phase produces | path/to/file.mjs | yes | tests/first.test.mjs |
| Second artifact | path/to/other.mjs | no | manual review |

Notes about this phase — context, gotchas, external dependencies. Freeform.

---

## Phase B — <phase title>

**Gate A → B:** both phase-A deliverables land and their verifiers pass.

**Gate:** what must be true to unblock Phase C. Example: "orchestrator round-trip
test passes + boundary-enforcement grep exits 0".

| Deliverable | File(s) | Ralph-able? | Verifier |
|---|---|---|---|
| Heavier artifact | scripts/thing.mjs | yes | tests/thing.test.mjs |
| Wiring | config/wiring.json | no | integration test |

Ralph-able tip: a task is Ralph-able if there exists a deterministic verifier
(test suite, lint, grep, compile) whose pass/fail state a loop can check. Agent
judgment calls, UX polish, and doc writing are NOT Ralph-able.

---

## Phase C — <phase title>

**Gate B → C:** boundary grep exits 0 and all Phase-B tests pass.

**Gate:** what "done" means for the whole project.

| Deliverable | File(s) | Ralph-able? | Verifier |
|---|---|---|---|
| End-to-end flow | commands/run.md | no | example project runs clean |
| Docs | README.md | no | human review |

**Verifier:** `scripts/validate-plugin.mjs` — meta-check that all phase gates and
verifiers are wired correctly.
