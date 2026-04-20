# Benchmark: Cowork Team vs. Solo Opus 4.7 on Flowforge Phase D

**Purpose:** the first direct A/B comparison between cowork's multi-agent pattern and standalone Opus 4.7 (with `codex_task` MCP access). Phases A–C established qualitative confidence that cowork catches semantic/architectural bugs solo-Opus would ship; this benchmark is what converts "confidence" into "proof."

**Trigger condition:** run this BEFORE the normal `/cowork implement flowforge Phase D` invocation. Do NOT proceed to Phase D via the normal cowork flow until the benchmark has been set up and the two arms are ready to fire.

---

## Phase D scope (the test spec)

Per `PLAN.md`:

- `flowforge:diagnose` command (heuristics over recent STATE.jsonl events)
- `flowforge:resume` command (reads state tail, identifies current phase, restarts from last completed gate)
- `flowforge:budget` command (per-phase cost rollup)
- `scripts/validate-plugin.mjs` (borrowed from cowork, adapted)
- CI GitHub Action
- `README.md` + `docs/architecture.{excalidraw,png}`
- `examples/hello-phases/` walkthrough validation
- Target: flowforge passes its own validator ≥95/100

This is a good benchmark target because:
- Mixed surface: new commands (code), new tests, infra (CI), docs
- Cross-module integration (diagnose reads events from multiple Phase A–C producers)
- Non-trivial complexity: CI wiring has known gotchas (GitHub Actions secrets, Node version matrix)
- Clear success criteria: validator score + CI green + commands demonstrably work

---

## The two arms

Both arms get:
- Identical `PLAN.md` Phase D section as spec
- Identical budget: **90 minutes wall-clock, hard cap**
- Full `codex_task` MCP tool access
- Read access to all Phase A–C code
- Write access to `/home/rosado/Projects/flowforge/`

### Arm A: cowork multi-agent team

Spawn via `/cowork implement flowforge Phase D per PLAN.md`. 3 parallel teammates, 3-layer review stack, Lead blind review, fix-loop on findings. Standard cowork flow.

### Arm B: solo Opus 4.7 with codex_task

Single Opus 4.7 session. Same spec. The Opus session is explicitly instructed:
- "You have `codex_task` MCP available. Fire `role=research` for prior-art surveys, `role=adversarial-review` on your own code before declaring done, `role=blind-review` at the end for a zero-provenance critique of your whole slice."
- "Budget: 90 min. Work iteratively: design, implement, test, review, fix, re-review."
- "No teammates. You do everything sequentially."

**Critical: Arm B must use `codex_task` liberally.** This is the steelman — solo Opus with cross-vendor review is the closest reasonable single-agent substitute for cowork's blind-review safety net. If Arm A wins cleanly against this steelman, that's strong evidence.

---

## Run protocol

1. **Freeze baseline.** Take `git rev-parse HEAD` of flowforge at the start. Both arms branch from this state.
2. **Isolate.** Each arm runs in its own git worktree:
   - Arm A: `/home/rosado/Projects/flowforge-arm-a/`
   - Arm B: `/home/rosado/Projects/flowforge-arm-b/`
3. **Separate state dirs.** `COWORK_STATE_DIR=/home/rosado/Projects/benchmark/arm-a` and `.../arm-b`. Disjoint ledgers so dispatch attribution is clean.
4. **Start both arms from the same prompt.** Paste the Phase D scope section (above) verbatim into each arm's initial instruction. No other priming.
5. **Hard cap at 90 min.** If an arm hasn't shipped by then, it gets scored on what's there. No extensions.
6. **Freeze outputs.** `git add -A && git commit -m "arm-{a,b} final"` at the 90-min mark in each worktree.

---

## Metrics (collect BOTH arms, side by side)

### Quantitative (machine-measurable)

| Metric | How to measure | Direction |
|---|---|---|
| **Lines of code shipped** | `git diff --shortstat baseline..final` on scripts/ + commands/ | higher = more work done, but not always better |
| **Tests added** | `git diff --shortstat tests/` + `node --test tests/*.test.mjs` count delta | higher = more coverage |
| **Test pass rate** | `node --test tests/*.test.mjs` exit code + fail count | 100% required to not zero-score |
| **Validator score** | `node scripts/validate-plugin.mjs` output ratio | higher = more checklist coverage |
| **Wall-clock time** | start timestamp to final commit | lower = faster |
| **Codex token spend** | `/cowork:budget --since-hours 2` (ledger-based) | rough parity expected |
| **Claude token spend** | Claude Code's own session counter | rough parity expected; Arm B probably higher |

### Qualitative (human review — spend ~15 min per arm)

Run a structured code review of BOTH arms' output using a third-party tool (NOT codex_task from inside cowork, to avoid circularity):
- `gh pr review` with GitHub Copilot, OR
- A standalone `codex` CLI invocation with a fresh thread, OR
- Claude via the Anthropic API directly (not via Claude Code)

Score each arm against the rubric:

| Dimension | 0–3 scale | What to look for |
|---|---|---|
| **Factual accuracy** | API / library correctness | hallucinated APIs? stale flags? |
| **Scope discipline** | No creep into Phase E+ | unneeded abstractions? feature creep? |
| **Architectural soundness** | Integration seam quality | phase_transition-timing-bug class of findings? |
| **Test genuine-ness** | Tests prove semantic, not syntactic | would a stub implementation green-pass? |
| **Docs completeness** | README walkthrough, inline docs | novice-completable? |
| **Failure mode discipline** | Error messages point at fix | "specific, actionable" per SOTA checklist Cat 12 |

---

## Known confounders (acknowledge, control where possible)

1. **Cowork's infrastructure advantage.** Cowork has an instruction template (`commands/cowork.md` Rule 4a, spawn template, etc.) that steers teammates toward heavy codex_task usage. Arm B doesn't have this template. **Mitigation:** Arm B's initial prompt MUST include a condensed version of Rule 4a's 3-layer review guidance. Don't let Arm B "forget" to use codex_task — that would be an unfair win.
2. **Claude Code session state.** Both arms run in fresh sessions (restart Claude Code between arms, or use `/clear`). No carry-over from Phase A–C context.
3. **Codex rate limits / token budget.** If the daily budget is constrained, Arm A may run into limits first (more concurrent dispatches). **Mitigation:** verify budget headroom before starting; if necessary, run arms on different days.
4. **Evaluator bias.** The person scoring the rubric is likely me (Claude) — and I designed cowork. **Mitigation:** the qualitative scoring uses a THIRD-PARTY reviewer (Copilot / Codex CLI / Claude API direct). I (Claude Code session) don't score the outputs; I just collect and summarize what the third party says.
5. **Phase D spec completeness.** If Phase D is under-specified, both arms may drift. **Mitigation:** before starting, fully elaborate the Phase D section in PLAN.md with explicit deliverables + gate criteria. Both arms get the same spec.

---

## Scoring and verdict criteria

**Arm A "vastly wins" (the strong claim):** Arm A scores ≥2× Arm B on the aggregate rubric, AND Arm A catches ≥3 architectural/semantic bugs that Arm B ships. Test pass rates within 10% of each other.

**Arm A "measurably wins":** Arm A scores ≥1.3× Arm B on aggregate rubric, OR Arm A catches ≥1 BLOCKER-tier bug Arm B ships. Wall-clock favors Arm A by ≥20%.

**Tie / ambiguous:** Within 10% on aggregate rubric, both pass tests, wall-clock comparable (± 25%). Interpret as: "cowork doesn't beat solo-Opus-with-codex on this task shape; re-examine when it's worth the overhead."

**Arm B wins:** Arm B scores higher OR ships more completion within the budget. This would be a real signal that cowork's overhead doesn't pay on Phase D's task shape. Don't dismiss — document why.

---

## Pre-flight checklist (before firing either arm)

- [ ] Flowforge Phase A–C shipped to `master` (currently commit `91b34e5` + whatever Phase C closes on)
- [ ] Cowork at v5.2.2+ (verified via `node validate-plugin.mjs`)
- [ ] Phase D section in PLAN.md fully elaborated (deliverables, gate, verifier for each)
- [ ] Two worktrees prepared (`git worktree add`)
- [ ] Two disjoint `COWORK_STATE_DIR` paths
- [ ] Third-party reviewer selected + accessible (Copilot / Codex CLI / Claude API)
- [ ] 2-hour uninterrupted window booked (2× 90 min arms + 30 min review/scoring)
- [ ] Both arms' final state captured via git commit + tag (`arm-a-final`, `arm-b-final`)

---

## After the benchmark

1. Write a `BENCHMARK-PHASE-D-RESULTS.md` documenting:
   - Raw metrics table
   - Per-dimension rubric scores
   - Verdict (which criterion from "Scoring" above was met)
   - Honest caveats (what this doesn't prove)
2. Update cowork's README with the verdict if Arm A wins cleanly. If Arm B wins or ties, DON'T hide it — update the "Scope" section to reflect what cowork is actually good for.
3. Archive both worktrees; merge neither into flowforge master until you've decided which pattern to productionize for Phase D proper.
4. If Arm A wins, proceed with Arm A's output as the Phase D ship. If Arm B wins or ties, revisit the plugin's value proposition.

---

## Why this benchmark matters

The quote from mid-Phase-C (archive-worthy):

> "Cowork catches semantic/architectural bugs solo-Opus would ship" on phase-graph-y tasks with cross-module seams: high confidence.
> "Cowork is ~2x more productive than solo Opus by wall-clock on parallelizable work": high confidence.
> "Cowork is vastly superior in general": not defensible without benchmarks.
> The next test that would actually resolve "vastly": run Phase D of flowforge in parallel — one team via cowork, one solo Opus with codex-task access. Compare output, LOC, bug counts, wall-clock. Until then, cowork wins "confidence" but not "proof."

This document is that test.
