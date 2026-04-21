---
description: Start the flowforge interview — the upfront conversation that extracts a PLAN.md in which every phase has a machine-verifiable gate. Run once, at project bootstrap; the rest of the flow is autonomous.
argument-hint: '[<workspace-dir>]'
allowed-tools: Bash(node:*)
---

Run:

```bash
# $ARGUMENTS is a single unquoted token — extract an optional workspace path,
# dropping anything with shell metacharacters (no injection surface).
FLOWFORGE_INTERVIEW_WS=""
for word in $ARGUMENTS; do
  case "$word" in
    *[\|\&\;\<\>\(\)\`\$\\\"\'\*\?\[\]\{\}\!\#]*) continue ;;
  esac
  case "$word" in
    .|[~]|/*|[~]/*|[A-Za-z0-9_.-]*)
      if [ -z "$FLOWFORGE_INTERVIEW_WS" ]; then
        FLOWFORGE_INTERVIEW_WS="$word"
      else
        FLOWFORGE_INTERVIEW_WS="$FLOWFORGE_INTERVIEW_WS $word"
      fi
      ;;
    *) ;;
  esac
done
# Default to cwd if the caller didn't supply a workspace.
: "${FLOWFORGE_INTERVIEW_WS:=$PWD}"

echo "## Current interview state"
node "${CLAUDE_PLUGIN_ROOT}/scripts/interview.mjs" resume --workspace "$FLOWFORGE_INTERVIEW_WS"

echo
echo "## Next step"
echo "Invoke the \`interviewer\` skill and drive the interview for workspace \`$FLOWFORGE_INTERVIEW_WS\`."
echo "Follow the protocol in skills/interviewer/SKILL.md. Every question/answer/"
echo "draft/probe goes through \`node \${CLAUDE_PLUGIN_ROOT}/scripts/interview.mjs\`"
echo "so the event log captures the full conversation."
```

## Purpose

The interview is flowforge's only human-input phase. Its output is a `PLAN.md` with a machine-verifiable gate on every phase, so the rest of the run doesn't need mid-phase checkpoints.

- **New projects:** run this right after `/flowforge:init`. The interviewer skill will elicit project scope, decompose into phases, grill on Ralph-ability, draft gates, and probe low-confidence gates until every phase has a verifiable gate.
- **Existing projects (hand-authored PLAN.md):** if you already have a PLAN.md you'd rather not replace, run `node ${CLAUDE_PLUGIN_ROOT}/scripts/interview.mjs skip --workspace <dir> --reason "hand-authored"` to log a bypass. `advance.mjs` then unblocks the first phase transition.
- **Already interviewed:** this command reports "complete" and stops — re-interview is not supported in v1 (create a new workspace or manually clear `STATE.jsonl`).

## What the interviewer does

1. Reads your initial request, clarifies until it can state a one-sentence goal.
2. Proposes a phase graph and iterates with you on ordering.
3. For each phase, forces you to name a concrete command/script/test that returns 0 when the phase is done and non-zero otherwise.
4. Probes low-confidence gates against concrete examples before closing.
5. If any phase genuinely cannot be machine-verified upfront, abandons the interview honestly and tells you flowforge is not the right tool — it does not hallucinate a gate to save the session.
6. Writes `PLAN.md` and emits `interview_complete`, which unblocks phase advancement.

## Exit states

- `interview_complete` on the log → PLAN.md written, `advance.mjs` unblocked.
- `interview_abandoned` → no PLAN.md, advance stays blocked. Use a different tool.
- `interview_skipped` → no interview ran; PLAN.md must exist or be authored by hand; advance unblocked.

## See also

- `skills/interviewer/SKILL.md` — the conversation protocol.
- `scripts/interview.mjs --help` — raw CLI reference (9 subcommands).
- `/flowforge:init` — runs before interview; scaffolds the workspace.
- `/flowforge:resume` — for post-interview state inspection.
