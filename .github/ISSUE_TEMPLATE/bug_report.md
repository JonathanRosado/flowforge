---
name: Bug report
about: Something flowforge did or didn't do that it shouldn't have.
title: '[bug] '
labels: bug
assignees: ''
---

## What happened

<!-- One or two sentences. If it's "the plugin doesn't load", say so. -->

## Reproduction

<!-- Minimal steps. The shorter, the faster we can triage. -->

1.
2.
3.

## Expected vs. actual

- **Expected:**
- **Actual:**

## State-log snapshot

<!-- If this is a runtime bug (phase stuck, gate misfiring, advance refusing),
run this and paste the tail here: -->

```bash
/flowforge:diagnose --last 100
```

```
<paste output>
```

## Environment

- flowforge version: `<from plugin.json, e.g. 1.1.0>`
- Node.js: `node -v`
- OS: `uname -a` (Linux/macOS) or Windows version
- Claude Code version: `<from /help>`
- Cowork installed? `yes` / `no` (if yes, version)

## Additional context

<!-- Stack traces, STATE.jsonl excerpts with sensitive info redacted,
anything else that'd help debug. -->
