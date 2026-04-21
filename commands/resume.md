---
description: Identify current phase, last completed gate, and the next recommended action. Detects and surfaces mid-Ralph/mid-gate crashes with concrete recovery commands.
argument-hint: '[--json] [--workspace DIR]'
allowed-tools: Bash(node:*)
---

Run:

```bash
FLOWFORGE_RESUME_ARGS=()
for word in $ARGUMENTS; do
  case "$word" in
    *[\|\&\;\<\>\(\)\`\$\\\"\'\*\?\[\]\{\}\!\#]*) continue ;;
  esac
  case "$word" in
    --json|--workspace|--help|-h|.|[~]|/*|[~]/*|[A-Za-z0-9_.-]*)
      FLOWFORGE_RESUME_ARGS+=("$word")
      ;;
    *) ;;
  esac
done
node "${CLAUDE_PLUGIN_ROOT}/scripts/resume.mjs" "${FLOWFORGE_RESUME_ARGS[@]}"
```

## Purpose

Resume answers one question: *what do I do next?*

It reads `STATE.jsonl`, identifies the current phase, the last completed gate,
and any stale Ralph/gate runs (starts without matching terminal events), then
emits a single **next recommended action** driven by a priority ladder:

1. **resolve_escalation** — unresolved escalations block everything else.
2. **recover_ralph** — a Ralph loop crashed mid-iteration. Concrete
   `rm <lockfile>` + re-invoke commands are provided.
3. **recover_gate** — the gate-runner itself crashed (rare).
4. **fix_and_retry_gate** — the most recent gate action was a block. The
   remediation hint from the gate script is surfaced.
5. **continue_phase** — phase is in progress, no blockers; keep working.
6. **advance_phase** — phase is complete. The `advance.mjs` command is
   pre-filled.
7. **bootstrap** — no phase has started yet.

Idempotent — reading never writes events. Running `/flowforge:resume` twice
in a row yields identical analysis (only the `generated_at` timestamp in
`--json` mode changes).

## Flags

- `--json` — emit a versioned envelope instead of human text. Includes
  `current_phase`, `last_gate_pass`, `last_gate_block`, `stale_ralph_runs`,
  `stale_gate_runs`, `unresolved_escalations`, `next_action`.
- `--workspace DIR` — operate on a workspace other than cwd.

## Exit codes

- `0` — no stale runs, no unresolved escalations. Next action is
  forward-progress (continue/advance/bootstrap/fix_and_retry_gate).
- `1` — stale Ralph/gate run detected OR unresolved escalations pending.
- `2` — usage error.

## Stale-run detection

A Ralph loop is considered **stale** when its `ralph_start` event has no
matching terminal event (`ralph_complete`, `ralph_exhausted`, `ralph_cancelled`,
`ralph_error`) for the same `run_id`. Similarly, a gate is stale when a
`gate_start` has no matching `gate_pass`/`gate_block`/`gate_error`. Both cases
typically mean the process was SIGKILLed or the machine lost power.

For stale Ralph runs, resume prints the exact `rm` command for the lockfile
at `<stateDir>/ralph.<phase-slug>.lock` — removing it by hand is the safest
way to guarantee the next invocation starts cleanly.

## Relationship to /flowforge:diagnose

- **diagnose** answers: "what's wrong?"
- **resume** answers: "what do I do next?"

Run diagnose when something feels off. Run resume when you know you need to
pick up where you left off.
