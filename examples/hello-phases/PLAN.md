---
project: hello-phases
goal: "Demonstrate the flowforge phase-graph + Ralph-loop cycle end-to-end in under 2 minutes."
target_score: 3.0
timeline: 15 minutes
---

# hello-phases — Implementation Plan

A toy three-phase project that exercises every flowforge primitive:
initialization, a gate script, a Ralph loop, and a scoring verifier.
Use it to smoke-test the plugin after install and as a template for your
first real project.

---

## Phase A — setup

Verify the project is initialized: PLAN.md exists at the workspace root.

**Gate:** `gates/setup.sh` — passes when `test -f PLAN.md` exits 0.

| Deliverable | File(s) | Ralph-able? | Verifier |
|---|---|---|---|
| Project layout | PLAN.md | no | gates/setup.sh |

This phase is the cheapest possible gate. It exists to prove the init
step worked and the gate-runner can reach the script.

---

## Phase B — run

Ralph the hello verifier until it converges. The verifier passes when
`artifacts/hello.txt` exists and contains the word "hello".

**Gate B → C:** phase-A gate passed.

**Gate:** `gates/run.sh` — passes when the expected artifact is present.

| Deliverable | File(s) | Ralph-able? | Verifier |
|---|---|---|---|
| Hello artifact | artifacts/hello.txt | yes | verifiers/without-groundtruth/hello.mjs |

To satisfy this phase: `echo hello > artifacts/hello.txt`. The Ralph
loop will converge on iteration 1 once the artifact exists.

---

## Phase C — verify

Score the artifact with the hello verifier and assert the score is 1.0.

**Gate C → done:** phase-B gate passed.

**Gate:** `gates/verify.sh` — runs the scoring verifier and checks the score.

| Deliverable | File(s) | Ralph-able? | Verifier |
|---|---|---|---|
| Verified output | artifacts/hello.txt | no | verifiers/without-groundtruth/hello.mjs |

**Verifier:** `verifiers/without-groundtruth/hello.mjs` — returns 1.0 when
the artifact contains "hello", 0.0 otherwise.
