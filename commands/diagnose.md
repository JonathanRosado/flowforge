---
description: Surface actionable findings from STATE.jsonl — stuck phases, repeatedly-blocked gates, exhausted Ralph loops, budget overruns, unresolved escalations, schema drift.
argument-hint: '[--last N] [--json] [--token-budget NUM] [--workspace DIR]'
allowed-tools: Bash(node:*)
---

Run:

```bash
FLOWFORGE_DIAGNOSE_ARGS=()
for word in $ARGUMENTS; do
  case "$word" in
    *[\|\&\;\<\>\(\)\`\$\\\"\'\*\?\[\]\{\}\!\#]*) continue ;;
  esac
  case "$word" in
    --last|--json|--token-budget|--workspace|--help|-h|[0-9]*|.|[~]|/*|[~]/*|[A-Za-z0-9_.-]*)
      FLOWFORGE_DIAGNOSE_ARGS+=("$word")
      ;;
    *) ;;
  esac
done
node "${CLAUDE_PLUGIN_ROOT}/scripts/diagnose.mjs" "${FLOWFORGE_DIAGNOSE_ARGS[@]}"
```

## Purpose

Diagnose is the first stop when a flowforge project feels stuck or degraded.
It walks the last N events of `STATE.jsonl` (default 50) and runs a small
set of heuristics, each of which either returns a single finding or nothing.
Findings are grouped by severity:

- **HIGH** — work is not progressing and the plugin cannot tell why without you:
  `phase_stuck`, `gate_repeatedly_blocked`, `ralph_exhausted`, `unresolved_escalations`.
- **MEDIUM** — chronic or budget-level degradation: `gate_flapping`, `budget_exceeded`.
- **LOW** — informational: `schema_drift`.
- **INFO** — `healthy` (everything looks fine) or `empty_ledger` (no activity yet).

Every finding carries a remediation string — what to do next.

## Flags

- `--last N` — inspect the last N events (default 50).
- `--json` — emit a versioned envelope `{schema_version, generated_at, window, summary, findings[]}`
  instead of human text. Stable for piping into jq or `/flowforge:resume`.
- `--token-budget NUM` — declare a codex-token budget; enables `budget_exceeded`.
  Without this flag, budget findings are never emitted (prevents spam).
- `--workspace DIR` — run against a different workspace. Default is cwd.

## Exit codes

- `0` — no HIGH findings (safe to proceed).
- `1` — one or more HIGH findings (use as a gate-blocker signal in CI).
- `2` — usage error.

## Typical invocations

- `/flowforge:diagnose` — quick health check of the current workspace.
- `/flowforge:diagnose --last 200` — wider window when the issue is further back.
- `/flowforge:diagnose --json` — machine-readable output for downstream tools.
- `/flowforge:diagnose --token-budget 500000` — include budget-overrun check.

## When to use this vs. /flowforge:resume

- Use **diagnose** when something feels off and you're not sure what.
- Use **resume** when you know the project is mid-phase and you want the next step.
- diagnose tells you *what's wrong*; resume tells you *what to do next*.
