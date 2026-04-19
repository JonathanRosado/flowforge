# Flowforge — /cowork task brief

This is the task brief for invoking `/cowork` to implement flowforge. Copy the prompt section below into a `/cowork` invocation.

## Context summary (for the Lead)

We're building **flowforge**, a Claude Code plugin in the long-horizon phase-graph + Ralph-loop genre. It is the successor to cowork for projects that span days and need machine-verifiable gates between phases. Full plan: `/home/rosado/Projects/flowforge/PLAN.md`.

The lead should read `PLAN.md` first, then dispatch teammates phase by phase. The lead is the routing orchestrator per Rule 2a in `/cowork:cowork` — it does NOT do specialist work itself except for synthesis across teammate outputs.

## /cowork invocation prompt

```
/cowork implement flowforge Phase A (core primitives) per /home/rosado/Projects/flowforge/PLAN.md.

Working directory: /home/rosado/Projects/flowforge

Concretely for Phase A, deliver:
1. scripts/lib/state-log.mjs — STATE.jsonl writer with schema_version=2 (extends cowork's v1 with phase field), LEDGER_LINE_BYTE_CEILING enforcement, COWORK-compatible append semantics.
2. scripts/lib/plan-graph.mjs — PLAN.md loader (YAML frontmatter + markdown phase sections).
3. scripts/ralph.mjs — Ralph loop primitive with MAX_ITER default 50, verifier contract (exit 0 = done), stderr feedback to next iteration, every iteration appends to STATE.jsonl.
4. scripts/gate.mjs + gates/ directory convention — gate runner that reads gates/<name>.sh, logs pass/block, surfaces remediation.
5. scripts/lib/paths.mjs — FLOWFORGE_STATE_DIR env override (same pattern as cowork's COWORK_STATE_DIR).
6. tests/ — unit tests for each of the above. All must pass before Phase A is complete.
7. .claude-plugin/plugin.json — minimal initial manifest (name=flowforge, version=0.1.0).

Phase A gate: all unit tests pass + scripts/validate-plugin.mjs (when we port it in Phase D) should load plugin.json cleanly. For now, the gate is just "all tests pass + no uncaught exceptions on trivial smoke invocation".

Teammate composition (Lead should spawn 3 parallel Claude teammates):

- Teammate: state-log-builder (role=coding). Owns state-log.mjs + tests.
  Mandatory: call codex_task with role=coding for the POSIX O_APPEND atomicity guarantee details; call codex_task with role=adversarial-review on your first complete draft.

- Teammate: plan-graph-builder (role=coding). Owns plan-graph.mjs + tests + initial PLAN.md template.
  Mandatory: call codex_task role=research on "YAML frontmatter parsers in pure JS, no dependencies" before picking an approach.

- Teammate: ralph-runner-builder (role=coding). Owns ralph.mjs + gate.mjs + paths.mjs + tests.
  Mandatory: call codex_task role=adversarial-review on the Ralph prompt design specifically — this is the part most likely to have subtle bugs (stderr feedback size, budget exhaustion semantics, verifier exit code interpretation).

All three teammates:
- Write to /home/rosado/Projects/flowforge, not into their worktrees
- Use isolation=worktree when exploring, merge to main when converged
- Emit escalate events (ledger escalate) if they hit uncertainty > 70% on irreversible decisions

Lead's job after teammates converge:
- Synthesis pass: verify no overlapping responsibility, no file collisions, tests pass collectively
- Run codex_task role=blind-review on the whole Phase A output
- If blind review surfaces blockers, dispatch fix-loop teammate(s)
- When Phase A gate passes, update /home/rosado/Projects/flowforge/PLAN.md with "Phase A: complete YYYY-MM-DD" and stop. Do NOT auto-advance to Phase B — user confirms between phases.

Scope discipline: do NOT build Phase B, C, or D primitives during Phase A. Keep each teammate on their single deliverable. Resist scope creep from "while I'm here I'll also add...".

Budget: 2-3 hours of elapsed time. If a teammate is going long, escalate before pushing.
```

## Pre-flight checklist (before running /cowork)

- [ ] `/cowork:setup` reports all prerequisites ready
- [ ] Agent Teams env var is set
- [ ] Recent `/cowork:diagnose` shows no `codex_silence` or `unresolved_escalations` from prior runs
- [ ] Run `/cowork:teams-cleanup` if any prior team state is stuck
- [ ] Confirm cowork plugin is at v5.2.0 (`node ~/.claude/plugins/cache/cc-plugins/cowork/1.2.0/scripts/validate-plugin.mjs`)
- [ ] Git-init /home/rosado/Projects/flowforge so teammates have a clean worktree base

## After /cowork completes

1. Inspect: `/cowork:budget --since-hours 6` — how many Codex tokens did Phase A cost?
2. Inspect: `/cowork:diagnose` — any unresolved issues?
3. Run the tests: `cd /home/rosado/Projects/flowforge && node --test tests/` — all green?
4. Human review: does the architecture match PLAN.md?
5. If all green, mark Phase A complete in PLAN.md and plan the Phase B invocation.
