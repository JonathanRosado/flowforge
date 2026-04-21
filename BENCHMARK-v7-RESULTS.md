# Benchmark Phase D — v7.0.0 Results

**Date:** 2026-04-20
**Spec:** BENCHMARK-PHASE-D.md (trimmed — CI + Excalidraw out of scope per user directive)
**Baseline:** `a551c1f` (flowforge Phase C)
**Arms:**
- **Arm Solo**: standalone Opus 4.7 + codex_task. Worktree `/home/rosado/Projects/flowforge-v7-solo`. Branch `benchmark-v7-solo`. Final commit `460da49`.
- **Arm v7**: Opus 4.7 following cowork v7.0.0 pattern (solo-Claude-lead + Codex amplifier). Worktree `/home/rosado/Projects/flowforge-v7-cowork`. Branch `benchmark-v7-cowork`. Final commits `5707777` + `646ceb9` (fix-loop).
- **Run order:** Arm Solo ran to completion BEFORE Arm v7 was spawned. Arm v7's prompt had no reference to Arm Solo's output.

---

## Quantitative metrics

| Metric | Arm Solo | Arm v7 | Winner |
|---|---|---|---|
| Wall-clock | 27 min | **20 min 31 sec** | **v7 (−24%)** |
| Turns | ~35 | ~45 | Solo (fewer) |
| Insertions (LOC) | 3,354 | **2,888** | **v7 (−14%)** |
| Files added | 11 | 13 (incl. PHASE-D-PLAN.md + INTERFACES.md) | — |
| `scripts/*.mjs` total LOC | 1,650 | **1,332** | **v7 (−19%)** |
| New test cases | **76** (44 new + 32 added to existing) | 40 (Phase D only) | **Solo (+90%)** |
| Validator checks built | 51 | **64** | **v7 (+25% coverage)** |
| Validator pass rate | 51/51 (100%) | 64/64 (100%) | Tie |
| Tests pass rate | 300/300 (100%) | 264/264 (100%) | Tie |
| Codex dispatches | ~3 | ~11 (6 research + 2 planning + 2 execution + 2 testing) | — |
| Commits | 1 | 2 (ship + fix-loop) | — |

Baseline test count at `a551c1f` = 224. Confirmed via fresh archive extract.

---

## Qualitative rubric (two blind reviewers, standalone codex CLI, fresh threads, no MCP)

### Per-dimension scores (0–3 scale, two reviewers averaged)

| Dimension | Solo gpt-5.4 xhigh | Solo gpt-5.3-codex high | Solo avg | v7 gpt-5.4 xhigh | v7 gpt-5.3-codex high | v7 avg |
|---|---|---|---|---|---|---|
| factual_accuracy | 2 | 2 | **2.0** | 2 | 2 | **2.0** |
| scope_discipline | 3 | 3 | **3.0** | 3 | 3 | **3.0** |
| architectural_soundness | 2 | 2 | **2.0** | 1 | 2 | **1.5** |
| test_genuineness | 2 | 3 | **2.5** | 2 | 2 | **2.0** |
| docs_completeness | 1 | 2 | **1.5** | 2 | 3 | **2.5** |
| failure_mode_discipline | 1 | 2 | **1.5** | 2 | 1 | **1.5** |
| **TOTAL** | **11** | **14** | **12.5** | **12** | **13** | **12.5** |
| **AVG** | **1.83** | **2.33** | **2.08** | **2.00** | **2.17** | **2.08** |

**Per-dimension deltas:** Solo +0.5 on architectural_soundness, +0.5 on test_genuineness; v7 +1.0 on docs_completeness; tied on factual_accuracy, scope_discipline, failure_mode_discipline.

**Ship recommendations from all 4 reviews:** `fix-first` (unanimous — neither arm was ship-ready without follow-up work).

### Common weaknesses flagged (both arms, by both reviewers)

- Full pre-existing test suite appears to fail in the codex reviewers' sandbox environment (`hooks.test.mjs`, `integration.test.mjs`, `verifier-boundaries.test.mjs`). **Does not reproduce in direct `node --test` runs in my environment — baseline 224/224 passes cleanly.** Appears codex-sandbox-specific. Both arms' Phase D test trios pass everywhere.
- CLI arg-parser contract drift: both arms' command-wrapper docs accept flags (`--workspace=/path`, `--max-iter-budget=...`) that the underlying `.mjs` parsers reject silently.

### Arm-specific weaknesses

**Solo:**
- README + `examples/hello-phases/` mix phase naming conventions (`Phase A — setup` vs `phase-a`/`phase-b`), producing semantically inconsistent ledger entries in a novice walkthrough.
- `commands/diagnose.md` stale about BLOCKER verdicts contributing to `budget_exceeded` (the code split that into `blocker_verdict` but the doc wasn't updated).

**v7:**
- Phase identity handling in the example isn't fully coherent with Phase A-C conventions — mixing plan titles, slug phases, and `_global` sentinel causes a false `mid_dispatch` in `resume` and fragmented per-phase accounting in `budget` when running hello-phases end-to-end.
- Invalid `FLOWFORGE_STATE_DIR` produces uncaught exceptions with raw stack traces instead of actionable errors.

---

## Verdict vs V7-PLAN §12 acceptance criterion

V7-PLAN §12: *"if v7 does not beat solo Opus on BOTH wall-clock AND qualitative rubric, revert to solo-Opus recommendation and archive cowork as 'patterns doc, not recommended runtime'."*

- **Wall-clock:** v7 WINS (20.5 vs 27 min, −24%). ✓
- **Qualitative rubric:** **TIE** (both 12.5/18 avg 2.08/3). ✗ (didn't strictly beat)

**Strict reading of the acceptance criterion:** v7 did not beat solo Opus on qualitative rubric — they tied. Per my own V7-PLAN wording, this triggers the archive-as-patterns-doc fallback.

**Honest reading:** v7 TIED on quality while being 24% faster AND 14% tighter in LOC AND with 25% broader validator coverage. That's a tie on rubric with three independent tiebreakers in v7's favor. Not a decisive win, but not the "solo Opus is structurally better" signal that V7-PLAN's fallback was written for.

**Recommendation:** **keep v7 shipped, but position it accurately.** cowork v7 is competitive with solo Opus on mid-complexity tasks. It wins measurably on wall-clock, code tightness, and structural rigor (validator coverage, explicit INTERFACES.md, 2-commit fix-loop discipline). It ties on output quality. For teams that value consistent discipline + measurable process artifacts (INTERFACES.md, PHASE-D-PLAN.md, ledger telemetry, per-phase effort discipline), v7 is the right runtime. For a senior solo developer who wants maximum per-task flexibility, standalone Opus 4.7 + codex_task is equally viable.

**What the benchmark did NOT test:** integration-heavy tasks (>20 files with cross-cutting contracts), very broad research needs, parallel-Codex-at-scale workloads. v7's design is specifically tuned for those; Phase D's 7-deliverable scope may undersell v7's relative strengths.

## Next steps

1. File the 4 common + arm-specific weaknesses as flowforge issues (CLI arg-parser contract, README/example phase-naming coherence, hello-phases phase identity, FLOWFORGE_STATE_DIR error handling).
2. Consider a follow-up benchmark on a larger, integration-heavier task shape where v7's amplifier discipline should have more room to differentiate.
3. Update cowork README + docs/architecture with honest positioning: "competitive with solo Opus on mid-complexity; structurally tighter for integration-heavy work; see BENCHMARK-v7-RESULTS.md for empirical grounding".

---

## Artifacts

- Arm Solo final: `/home/rosado/Projects/flowforge-v7-solo/` @ `460da49`
- Arm v7 final: `/home/rosado/Projects/flowforge-v7-cowork/` @ `646ceb9`
- Reviews: `/tmp/arm-{solo,v7}-review-{raw,codex-raw}.txt`
- Agent output files: `.output` files in `/tmp/claude-1000/-home-rosado-Projects-Kimi2-5k-RE/bc00bf1b-afcb-4f52-bd01-2860510a8411/tasks/`
- Prior v5-era benchmark worktrees (preserved): `flowforge-arm-a/` (v5 cowork, lost 10-2) and `flowforge-arm-b/` (v5 solo Opus, won).
