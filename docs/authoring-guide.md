# Authoring guide

This guide is for **users building their own plugin project on top of
flowforge**. If you just want to try the primitives in 2 minutes, start with
[`examples/hello-phases/`](../examples/hello-phases/) instead.

---

## Conceptual model

Flowforge's vocabulary, in the order you'll meet it:

1. **Phase** — the top-level unit of work in the graph. A phase bundles
   deliverables that land together and share a gate. Coarser than a "task"
   in Airflow/Prefect; closer to a "phase" in Gradle/CMake.
2. **Gate** — a decision boundary between phases. A `gates/<name>.sh` script
   whose exit code is the pass/fail signal. Exit 0 = pass. Non-zero = block.
   Every block surfaces a `# REMEDIATION:` hint from the script's header.
3. **Verifier** — a script that decides whether a deliverable is done.
   Lives under `verifiers/<category>/`. A Ralph loop converges by running a
   verifier until it exits 0.
4. **Ralph loop** — the iterative repair primitive. `scripts/ralph.mjs`
   runs a verifier in a loop until exit 0 or the `--max-iter` budget is
   spent. Use it only when the deliverable has a deterministic verifier.
5. **PLAN.md** — the human-readable phase graph. YAML frontmatter + per-phase
   markdown sections. Parsed by `scripts/lib/plan-graph.mjs`.
6. **STATE.jsonl** — the append-only event log at
   `<workspace>/.flowforge/STATE.jsonl` (override with `FLOWFORGE_STATE_DIR`).
   One JSON entry per line, 4 KB per-entry ceiling, `schema_version: 2`.
   Source of truth for "what happened." Never hand-edit — writers go through
   `scripts/lib/state-log.mjs` or `scripts/lib/cross-ref.mjs`.

### The control plane — who runs what

Flowforge separates *deciding what to do next* from *doing it*. Terms you'll
see below:

- **Orchestrator** (`agents/flowforge-orchestrator.md`) — the single routing
  agent. Reads PLAN.md and STATE.jsonl; picks one **specialist** per unit of
  work; dispatches it via Claude Code's `Task` tool. Never does specialist
  work itself.
- **Specialist** — one of four skills the orchestrator can dispatch:
  `builder` (writes source), `auditor` (reads-only, returns a verdict),
  `ralph-runner` (drives a Ralph loop), `researcher` (read-only external
  investigation, optional Codex fan-out). Each lives in `skills/<name>/SKILL.md`.
- **Routing table / tiebreaker rules** — the deterministic decision tree in
  the orchestrator that maps work-type → specialist. Section 3 of
  `agents/flowforge-orchestrator.md` is authoritative.
- **Auditor verdict** — a structured JSON the auditor returns at
  end-of-phase; the orchestrator persists it as an `auditor_verdict` event
  via `scripts/lib/cross-ref.mjs#persistVerdict`. A phase cannot advance
  without a `pass` verdict carrying both `cross_ref_id` and
  `codex_dispatch_id`.

### The happy-path event sequence

```
project_initialized  ← init.mjs writes this
specialist_dispatch  ← dispatch.mjs, one per orchestrator dispatch
gate_pass            ← gate.mjs after a gates/<name>.sh exits 0
ralph_start
ralph_iteration*     ← one per Ralph loop iteration (may repeat)
ralph_complete       ← when the verifier exits 0
auditor_verdict      ← orchestrator persists the auditor's return value
phase_transition     ← advance.mjs, only after a pass verdict
```

Block events (`gate_block`, `builder_blocked`, `ralph_runner_rejected`,
`orchestrator_escalation`) are the alternative endings. Section "Escalation
protocol" below covers how to emit them.

---

## Writing a PLAN.md

`PLAN.md` has a YAML frontmatter block and one markdown section per phase.
The loader at `scripts/lib/plan-graph.mjs` is deliberately strict:

- **Frontmatter is flat YAML.** `key: value` per line. Nested objects and
  arrays are rejected. Quote values containing colons, `#`, or special chars.
- **Per-phase section is a level-2 or level-3 heading** (`## Phase A — <title>`
  or `### Phase A — <title>`; both are accepted by the parser).
- **`Gate:` line is human-readable intent.** The parser captures the whole
  line verbatim (e.g. `gates/setup.sh — passes when PLAN.md exists.`). It
  does NOT auto-extract the script path. You author the script at
  `gates/<gate-name>.sh` and then invoke it as
  `node scripts/gate.mjs <gate-name> --workspace <dir>` — flowforge looks
  up the script by the command-line `gate-name`, not by parsing the
  `Gate:` line. Gate name and phase name are independent.
- **Deliverables table** has four columns: `Deliverable | File(s) | Ralph-able? | Verifier`.
  The parser collects deliverable NAMES (first column) only.
  Phase-level `ralphable` and `verifier` fields are extracted SEPARATELY,
  from matching top-level lines in the phase body:
  - `ralphable` — set `yes` if any table row or section line contains
    a `Ralph-able?` column with `yes`/`true`. If the signal is unclear,
    the parser returns `null`.
  - `verifier` — extracted from a top-level `**Verifier:**` line in
    the phase body (e.g. `**Verifier:** path/to/check.mjs`). The
    per-row Verifier column of the deliverables table is *not* read
    by the parser.
  - For phases that need a single Ralph-able deliverable, write
    a dedicated `**Verifier:** <path>` line in the phase body — this is
    what `scripts/dispatch.mjs` reads to route the phase to `ralph-runner`
    vs `builder`.

### Minimal frontmatter

```yaml
---
project: my-project
goal: one-line statement of what this phase-graph accomplishes
target_score: 3.0
timeline: 3-4 weeks
---
```

Supported scalar types: string (quoted or bare), number, boolean
(`true`/`false`), `null`. Values with colons, URLs, or `#` must be quoted.

### Minimal phase section

```markdown
## Phase A — setup

Describe the phase's scope in a sentence or two.

**Gate:** `gates/setup.sh` — passes when <what the script checks>.

| Deliverable | File(s) | Ralph-able? | Verifier |
|---|---|---|---|
| First artifact | path/to/file.mjs | yes | tests/first.test.mjs |
| Second artifact | path/to/other.mjs | no | manual review |
```

The loader extracts each phase's `name`, `gate` (derived from the
`Gate:` line), `deliverables` array, `ralphable` boolean (phase-level),
`verifier` string (phase-level), and `raw_markdown`.

See [`PLAN-template.md`](../PLAN-template.md) for a fully-commented starter
and [`examples/hello-phases/PLAN.md`](../examples/hello-phases/PLAN.md) for a
working 3-phase example.

---

## Writing a gate

A gate is a shell script at `gates/<name>.sh`. The gate runner
(`scripts/gate.mjs`) executes it with `cwd = <workspace-root>` and
`env.FLOWFORGE_GATE = <name>`, then logs `gate_pass` or `gate_block` to
`STATE.jsonl`.

### Conventions

1. **Exit-code discipline.** 0 = pass, non-zero = block. Don't swallow
   failures; `set -euo pipefail` is strongly recommended.
2. **Remediation hint.** Put `# REMEDIATION: <one-line fix>` near the top
   of the script. The gate runner surfaces this line on block, so the
   user sees *exactly* what to do next without reading the script.
3. **Name parity.** Author the script at `gates/<gate-name>.sh` and invoke
   it as `node scripts/gate.mjs <gate-name>`. Gate name and phase name are
   independent.
4. **Containment** (enforced at resolve time by `scripts/gate.mjs`): the
   runner rejects path-traversal (`../`) and symlink escapes that would
   resolve outside the workspace. Scripts can live in `gates/` or any
   nested subdirectory of the workspace — keep them under `gates/` by
   convention.
5. **Execution.** The runner invokes scripts as `bash <script>`, so the
   executable bit is NOT required. You still need the `#!/usr/bin/env bash`
   shebang for correctness if anyone runs the script directly.

### Minimal example

```bash
#!/usr/bin/env bash
# REMEDIATION: Run 'npm test' locally and fix failures before retrying this gate.
set -euo pipefail
npm test
```

### Exit-code semantics

| Gate runner exit | Event written | Meaning |
|---|---|---|
| 0 | `gate_pass` | Script exited 0. Auditor can use this as evidence. |
| non-0 | `gate_block` | Script exited non-zero; the runner captures stderr tail and the `# REMEDIATION:` comment as `extra.remediation`. |
| (runner internal) | `gate_error` | Script not found, not executable, or traversal attempt. |

The auditor reads these events; it does not re-run the script. Making the
gate re-runnable without side effects is the author's responsibility.

---

## Writing a verifier

A verifier scores or checks a single deliverable. It lives under one of
three subdirectories under `verifiers/`:

| Directory | Use when |
|---|---|
| `training-time/` | You have ground-truth labels or a held-out validation split. E.g., exact-match accuracy, F1, BLEU. |
| `inference-time/` | You run during inference with no ground truth. E.g., JSON-parseability, call-graph consistency, structural invariants. |
| `without-groundtruth/` | You score without labels and without inference-time invariants. E.g., LLM-as-judge, rubric scoring, ensemble agreement. |

### Boundary rule

The boundary check (`scripts/check-verifier-boundaries.sh`, wrapped by
`gates/verifier-boundaries.sh`) enforces this one-way isolation matrix:

| From category | Forbidden imports |
|---|---|
| `training-time/` | `../inference-time/`, `../without-groundtruth/` |
| `inference-time/` | `../training-time/` |
| `without-groundtruth/` | `../training-time/` |

(The asymmetry is intentional: inference-time and without-groundtruth MAY
share helpers with each other, but neither can reach back into
training-time, and training-time cannot reach forward into either.)

The check rejects:

- Direct cross-imports (`from '../training-time/foo.mjs'`).
- `createRequire` laundering.
- `import.meta.resolve(nonLiteral)` escapes.
- `import.meta['url']` bracket-access tricks.
- `fs` path-literal escapes that reach a forbidden category.

The rule exists so that an inference-time verifier (which runs against
untrusted model output) cannot silently pick up a training-time dependency
that assumes sanitized input.

### Smoke block

Every verifier must have an `if (import.meta.url === \`file://\${process.argv[1]}\`)`
block so `node verifier.mjs` runs in isolation. This is what the Ralph loop
actually invokes — no framework wrapper, no test runner, just the file.

### Scoring contract

- Return a scalar in `[0.0, 1.0]` from your `scoreFoo` export.
- **Clamp unparseable input to 0.0** instead of throwing. The Ralph loop
  reads your exit code, not your stack trace.
- Exit 0 when the verifier passes its threshold, non-zero otherwise.
- On non-zero exit, write a `REMEDIATION:` line to stderr if the fix is
  clear. The Ralph loop feeds stderr into the next iteration's prompt.

### Minimal template (without-groundtruth)

```js
#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export function scoreFoo(input) {
  if (typeof input !== "string") return 0.0;
  // your scoring logic
  return 1.0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const target = resolve(process.cwd(), "artifacts/foo.json");
  if (!existsSync(target)) {
    process.stderr.write(`REMEDIATION: create artifacts/foo.json\n`);
    process.exit(1);
  }
  const score = scoreFoo(readFileSync(target, "utf8"));
  if (score < 1.0) {
    process.stderr.write(`score=${score.toFixed(2)} (needs 1.0)\n`);
    process.exit(1);
  }
  process.exit(0);
}
```

### Shipped examples, one per category

Flowforge ships a reference verifier in each category. Read these when
authoring your own — they show the exact smoke-block shape the Ralph loop
expects and the scoring conventions the category implies:

- `verifiers/training-time/exact-match.mjs` — exact-match accuracy against a
  labeled corpus.
- `verifiers/inference-time/compileable.mjs` — structural "does this parse?"
  check, no ground truth needed.
- `verifiers/without-groundtruth/callgraph-consistency.mjs` — rubric-style
  scoring without labels.

The hello-phases example uses
[`examples/hello-phases/verifiers/without-groundtruth/hello.mjs`](../examples/hello-phases/verifiers/without-groundtruth/hello.mjs),
which also demonstrates the Ralph self-seeding pattern (verifier writes its
own expected output on first invocation, so the loop converges immediately).

---

## Wiring hooks

Flowforge ships `hooks/hooks.json` with two `PreToolUse` guards for
`ralph.mjs` and `gate.mjs`. You typically don't need to edit these for a
user project — they're belt-and-suspenders containment checks.

If you add a hook, follow these rules:

- **Use `if: "Bash(* your-script.mjs *)"` matchers** — a catchall `Bash`
  matcher without an `if` clause fires on every shell command and slows the
  harness to a crawl. Always add the `if` early-exit clause.
- **Never put business logic in a hook.** Hooks are for containment and
  audit-time refusal, not for enriching events or coordinating work. If a
  hook needs to make a decision about what specialists run, that belongs in
  the orchestrator.
- **5-second timeout cap.** A slow hook blocks every matching tool call;
  keep them sub-second.

---

## Escalation protocol

Flowforge does not use a generic `<role>_escalate` event. Each specialist
has a specific block/escalation event type keyed to its role:

| Specialist | Event type | When to emit |
|---|---|---|
| `builder` | `builder_blocked` | Dispatch cannot proceed; deliverable needs research, a Ralph loop, or an audit. |
| `auditor` | (returns `block` verdict JSON) | The orchestrator persists it as `auditor_verdict` with `status: "block"`. The auditor itself writes nothing. |
| `ralph-runner` | `ralph_runner_rejected` | Preflight failure (missing verifier, not ralph-able, bad budget). |
| `researcher` | `researcher_rejected` | Research question is answerable from the repo alone. |
| `flowforge-orchestrator` | `orchestrator_escalation` | Routing is ambiguous and no tiebreaker rule applies. |

Each event's `extra` block should carry:

```js
{
  extra: {
    reason: "<string — why this can't proceed autonomously>",
    candidate_skills: ["<skill-name>", "..."],  // for routing escalations
    artifact_ref: "<path to artifact with detail>",  // optional
    deliverable: "<name>",  // when scoped to one deliverable
  }
}
```

Rules of escalation:

1. **Escalate, do not guess.** When the tiebreaker rules in the orchestrator
   resolve to nothing, emit an escalation event and wait. Never pick
   arbitrarily between two plausible specialists.
2. **Escalate with specificity.** "Something's wrong" is not actionable.
   Name the file, the event, or the policy that's conflicting.
3. **One escalation per dispatch.** If you escalate, return. Don't try
   alternate paths after an escalation — that's the human's call.
4. **Escalations are recoverable.** Once the human resolves the issue and
   re-dispatches, the specialist audits fresh; prior escalations are
   already on the log for diagnose/resume to see.

---

## Appendix: file layout

```
your-project/
├── PLAN.md                # authored per the "Writing a PLAN.md" section
├── gates/
│   ├── <gate-name>.sh     # one per phase's Gate: line (chmod +x)
│   └── README.md          # auto-seeded by init
├── verifiers/
│   ├── training-time/
│   ├── inference-time/
│   └── without-groundtruth/
└── .flowforge/            # (auto-created on first write)
    ├── STATE.jsonl        # append-only event log
    ├── artifacts/<run-id>/   # ralph stderr spools, auditor reports
    └── locks/             # per-phase dispatch serialization
```

Set `FLOWFORGE_STATE_DIR=<absolute-dir>` to put `STATE.jsonl` somewhere else
(e.g. the workspace root for easier `tail -f` inspection). The path must be
absolute; relative paths are rejected at resolve time.

**Note:** `scripts/init.mjs` also creates an empty placeholder file at
`<workspace>/STATE.jsonl` for convenience, but the authoritative event log
is always at the resolved `FLOWFORGE_STATE_DIR` location (default
`<workspace>/.flowforge/STATE.jsonl`). If you `tail` the top-level
`STATE.jsonl` and see nothing accumulating, you're looking at the
placeholder — check `.flowforge/STATE.jsonl` or your override.

The plugin's scripts (`gate.mjs`, `ralph.mjs`, `advance.mjs`, etc.) are
invoked from the plugin root — a user project does *not* vendor them.
Point `--workspace <your-project-dir>` when invoking, and flowforge resolves
`STATE.jsonl` to `<your-project-dir>/STATE.jsonl` (unless `FLOWFORGE_STATE_DIR`
overrides).
