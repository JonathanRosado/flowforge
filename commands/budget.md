---
description: Per-phase Codex token + dispatch rollup. Joins flowforge STATE.jsonl with cowork's ledger via crossref_attached events.
argument-hint: '[--phase NAME] [--since-hours H] [--json] [--workspace DIR]'
allowed-tools: Bash(node:*)
---

Run:

```bash
FLOWFORGE_BUDGET_ARGS=()
for word in $ARGUMENTS; do
  case "$word" in
    *[\|\&\;\<\>\(\)\`\$\\\"\'\*\?\[\]\{\}\!\#]*) continue ;;
  esac
  case "$word" in
    --phase|--since-hours|--json|--workspace|--help|-h|[0-9]*|.|[~]|/*|[~]/*|[A-Za-z0-9_.-]*)
      FLOWFORGE_BUDGET_ARGS+=("$word")
      ;;
    *) ;;
  esac
done
node "${CLAUDE_PLUGIN_ROOT}/scripts/budget.mjs" "${FLOWFORGE_BUDGET_ARGS[@]}"
```

## Purpose

Budget rolls up Codex token spend per flowforge phase. It joins flowforge's
`STATE.jsonl` with cowork's `ledger.jsonl` through `crossref_attached`
events:

1. Each flowforge Codex dispatch records a `crossref_minted` + `crossref_attached`
   pair carrying `{flowforge_id, cowork_id}`.
2. Cowork's `codex_dispatch_complete` row for that `cowork_id` carries
   `extra.token_usage.total`.
3. We pivot by the mint event's phase (stable — mint is recorded at dispatch
   time and never re-attributed).

Output columns:

| phase | codex_tokens | claude_tokens | dispatches | duration |
|---|---|---|---|---|

- **claude_tokens** is always `N/A` today: neither ledger records Claude-side
  usage. The column is reserved for the day upstream adds it.
- **duration** is the span from earliest to latest paired cowork dispatch
  timestamp within the phase (`-` when there's only one data point).

## Flags

- `--phase NAME` — filter to a single phase.
- `--since-hours H` — only count dispatches whose cowork timestamp is within
  the last H hours. Useful for debugging "what did I burn in the last hour?".
- `--json` — emit the versioned `{schema_version, totals, rows, caveats}`
  envelope.
- `--workspace DIR` — operate on a workspace other than cwd.

## Cowork-ledger resolution

Budget resolves cowork's ledger path using the same rules as
`codex-companion.mjs`:

1. `COWORK_STATE_DIR` env (absolute or `~/`-prefixed) → `<dir>/ledger.jsonl`.
2. Default: `<workspaceRoot>/.cowork/ledger.jsonl`.

If the cowork ledger is missing or empty, budget still runs — it reports
flowforge mint counts and surfaces a caveat. `codex_tokens` will be 0 in that
case.

## Caveats emitted

- `cowork ledger missing or empty` — joined data unavailable.
- `N orphan mint(s)` — flowforge minted a cross-ref but no matching
  `crossref_attached` was ever written. Usually means the dispatch never
  completed, or cowork's ledger was rotated.
- `claude_tokens is currently N/A` — always emitted until upstream adds
  Claude-side tracking.

## Typical invocations

- `/flowforge:budget` — full rollup across all phases.
- `/flowforge:budget --phase D --since-hours 2` — "what did Phase D burn in the last 2h?"
- `/flowforge:budget --json` — feed into a dashboard / jq pipeline.
