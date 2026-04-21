<h1 align="center">flowforge</h1>

<p align="center">
  <strong>A Claude Code plugin for long-horizon, multi-phase technical projects.</strong><br/>
  Break a week-long build into ordered phases, let agents work each phase, and only advance when a script you wrote says <em>"this phase is really done."</em>
</p>

<p align="center">
  <a href="https://github.com/JonathanRosado/flowforge/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/JonathanRosado/flowforge/ci.yml?branch=master&label=CI&logo=github" alt="CI"></a>
  <a href="https://github.com/JonathanRosado/flowforge/blob/master/LICENSE"><img src="https://img.shields.io/github/license/JonathanRosado/flowforge?color=blue" alt="License: MIT"></a>
  <a href="https://github.com/JonathanRosado/flowforge/releases"><img src="https://img.shields.io/github/v/release/JonathanRosado/flowforge?display_name=tag&include_prereleases&sort=semver" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A520-brightgreen" alt="Node ≥20">
  <img src="https://img.shields.io/badge/tests-365%20passing-brightgreen" alt="365 tests passing">
  <img src="https://img.shields.io/badge/validator-100%25-brightgreen" alt="Validator 100%">
</p>

<p align="center">
  <img src="docs/architecture.png" alt="flowforge architecture" width="820">
</p>

---

## Why

Long-horizon projects (ML training pipelines, multi-day refactors, build-system migrations, compiler work, experiment sweeps) have a structural problem that one-shot agents can't solve: **every phase depends on the previous one actually being done**, and "done" often requires more than vibes. flowforge gives you a phase graph where each transition is gated by a script — not by an LLM's opinion — and keeps a durable event log so the next session picks up exactly where the last one left off.

Under the hood: append-only `STATE.jsonl` event log, `PLAN.md` phase-graph loader, Ralph convergence loop (iterates a verifier until it exits 0), gate runner, a verifier library with enforced directory-boundary separation, an upfront **interview** phase that front-loads every human decision into a PLAN.md with machine-verifiable gates, and an orchestrator agent that routes phase-work to four specialist skills — **builder**, **auditor**, **ralph-runner**, **researcher** — plus a fifth, **interviewer**, that runs once at project bootstrap.

flowforge runs standalone and composes with [cowork](https://github.com/JonathanRosado/cowork) for heavy-reasoning Codex dispatch.

---

## Contents

- [When to use flowforge](#when-to-use-flowforge) · [Non-goals](#non-goals)
- [Quickstart](#quickstart)
- [Architecture](#architecture) · [Directory layout](#directory-layout)
- [Phase graph](#phase-graph)
- [Composition with cowork](#composition-with-cowork)
- [Commands reference](#commands-reference)
- [Development](#development)
- [Gotchas](#gotchas)
- [Project status](#project-status)
- [Contributing](#contributing) · [License](#license)

---

## When to use flowforge

Use flowforge when your project has:

- **Multiple phases** that must land in a specific order, and each phase has a
  gate the next phase depends on.
- **Long-running external compute** (training runs, multi-hour evaluations,
  large batch jobs) whose progress should be durable across session restarts.
- **Machine-verifiable gates** between phases — exit-code protocols you can
  script, not "looks good to me" review.
- **Multi-session work** where the next agent to open the project needs to
  reconstruct "what happened so far" from a log, not from a human handoff.
- **Specialist routing** where a single generalist prompt would swamp its own
  context; you want the orchestrator to dispatch the right skill at the right
  time with its own bounded context.

### Non-goals

- **One-shot tasks.** If a feature fits in one prompt, use a plain Claude Code
  session.
- **Code review of an existing PR.** Use `/review` or a dedicated review plugin.
- **Single-feature implementation.** Cowork is better for parallel dispatch of
  discrete coding work under one branch.
- **Real-time dashboards / hosted SaaS.** Flowforge is terminal-first and
  local by design.
- **Agent-judgment work inside a Ralph loop.** Ralph converges on
  deterministic verifiers; UX polish and doc writing are not Ralph-able.

---

## Quickstart

The 2-minute way to see flowforge work: run the `hello-phases` example
end-to-end. The example proves the full loop (init → dispatch → gate →
Ralph → auditor verdict → advance) with a trivially-passing verifier.

```bash
# From the flowforge plugin root:
WS=$(mktemp -d)
export WS
export FLOWFORGE_STATE_DIR="$WS"   # keep STATE.jsonl at $WS (not $WS/.flowforge)

# 1. init — writes PLAN.md, STATE.jsonl (with first project_initialized event),
#           gates/, verifiers/
node scripts/init.mjs "$WS"

# 2. overlay the example's 3 phases on top of the init scaffold
cp examples/hello-phases/PLAN.md "$WS/PLAN.md"
cp examples/hello-phases/gates/*.sh "$WS/gates/"
cp examples/hello-phases/verifiers/without-groundtruth/hello.mjs \
   "$WS/verifiers/without-groundtruth/hello.mjs"

# 3. skip the interview (example ships a hand-authored PLAN.md — in a real
#    project you'd run '/flowforge:interview "$WS"' here instead; see below)
node scripts/interview.mjs skip --workspace "$WS" \
  --reason "hand-authored example" --source example

# 4. routing decision + gate + Ralph loop
node scripts/dispatch.mjs "Phase A — setup" --workspace "$WS"
node scripts/gate.mjs setup --workspace "$WS"
node scripts/ralph.mjs "$WS/verifiers/without-groundtruth/hello.mjs" \
  --workspace "$WS" --phase phase-b --max-iter 3

# 5. synthesize the auditor verdict (normally a Codex blind-review does this)
node -e '
import("./scripts/lib/cross-ref.mjs").then(({persistVerdict, mintCrossRef}) => {
  const ref = mintCrossRef({phase:"phase-a", event_type:"blind_review", caller:"auditor"});
  persistVerdict(process.env.WS + "/STATE.jsonl", {
    verdict:"pass", phase:"phase-a", gate_name:"setup", gate_exit_code:0,
    codex_blocker_count:0, codex_high_count:0,
    codex_dispatch_id:"demo", cross_ref_id: ref.flowforge_id,
  });
  console.log("verdict persisted: cross_ref=" + ref.flowforge_id);
});
'

# 6. advance — emits phase_transition (refuses without both the pass verdict
#    above AND an interview_complete/interview_skipped event on the log)
node scripts/advance.mjs phase-a phase-b --workspace "$WS"

# 7. inspect what happened
cat "$WS/STATE.jsonl"
```

Full walkthrough with the auditor verdict shape, troubleshooting, and
expected output: [`examples/hello-phases/README.md`](examples/hello-phases/README.md).

### Where STATE.jsonl lives

By default, flowforge writes its event log to
`<workspace-root>/.flowforge/STATE.jsonl`. Set `FLOWFORGE_STATE_DIR=<absolute-dir>`
to put it somewhere else (the quickstart above uses this to keep the log
at `$WS/STATE.jsonl` for easier inspection). The path is always absolute —
relative paths are rejected at resolve time.

### To build your own project

Run `/flowforge:init <dir>` then `/flowforge:interview <dir>`. The interviewer skill will elicit your project scope, decompose it into phases, grill you on Ralph-ability (every phase must name a concrete verifier — `npm test`, `cargo build`, a grep, a lint), probe any low-confidence gates against concrete examples, and write a PLAN.md in which every phase has a machine-verifiable gate. After that, the rest of the run is autonomous — no mid-phase human checkpoints.

If your project genuinely can't be decomposed into machine-verifiable phases upfront (exploratory research, open-ended UX work), the interviewer will abandon honestly and tell you flowforge is not the right tool; the plugin refuses to hallucinate gates.

See [`docs/authoring-guide.md`](docs/authoring-guide.md) for hand-authoring `PLAN.md`, gate scripts, and verifiers when you prefer to skip the interview.

### Requirements

- **Node.js ≥ 20** (tested on 20.x and 22.x).
- **Claude Code** with plugin support enabled.
- **Optional:** [cowork](https://github.com/JonathanRosado/cowork) plugin
  v5.2.1+ for the Codex dispatch lane. Flowforge degrades gracefully if
  cowork is absent — the auditor returns a `block` verdict with
  `remediation: "blind_review_unavailable: dependency=cowork"` when a
  Codex-dependent audit step is reached, and the user sees exactly what's
  missing. Builders, Ralph loops, gates, `init`, `dispatch`, and `advance`
  all run without cowork.

---

## Architecture

Flowforge is built around four load-bearing primitives:

1. **`PLAN.md` — the phase graph.** YAML frontmatter + per-phase markdown
   sections describing deliverables, gates, verifiers, and Ralph-ability.
   Parsed by `scripts/lib/plan-graph.mjs`.
2. **`STATE.jsonl` — the event log.** Append-only, one JSON entry per line,
   4 KB per-entry ceiling. Lives at `<workspace>/.flowforge/STATE.jsonl`
   by default; override with `FLOWFORGE_STATE_DIR`. The source of truth
   for "what happened." Parsed by `scripts/lib/state-log.mjs`.
3. **Ralph loop (`scripts/ralph.mjs`).** Runs a verifier script in a loop
   until it exits 0 or the iteration budget is spent. Every iteration lands
   an event on the log.
4. **Gate runner (`scripts/gate.mjs`).** Executes a shell script at
   `gates/<name>.sh`; surfaces the script's `# REMEDIATION:` comment when
   the gate blocks.

On top of those sit the **orchestrator** (`agents/flowforge-orchestrator.md`), four **specialist skills** (`builder`, `auditor`, `ralph-runner`, `researcher`) that route and execute phase-work, plus the **interviewer** skill that runs once at project bootstrap to produce PLAN.md.

The architecture diagram at the top of this README is the same one reproduced here — edit the source at [`docs/architecture.excalidraw`](docs/architecture.excalidraw) (Excalidraw JSON) to update it. The [`docs/authoring-guide.md`](docs/authoring-guide.md) walks through building your own phase-graph project on top of flowforge.

### Directory layout

```
flowforge/
├── .claude-plugin/plugin.json    # plugin manifest
├── PLAN.md                        # phase graph (read-mostly for users)
├── PLAN-template.md               # template seeded by /flowforge:init
├── agents/flowforge-orchestrator.md
├── skills/{builder,auditor,ralph-runner,researcher}/SKILL.md
├── commands/                      # init.md, diagnose.md, resume.md, budget.md
├── scripts/
│   ├── {ralph,gate,init,dispatch,advance}.mjs
│   ├── check-verifier-boundaries.sh
│   └── lib/{state-log,plan-graph,paths,cross-ref,line-ring-buffer}.mjs
├── gates/                         # (project-specific .sh files)
├── verifiers/
│   ├── training-time/
│   ├── inference-time/
│   └── without-groundtruth/
├── hooks/hooks.json               # PreToolUse containment guards
└── tests/*.test.mjs               # node --test suite

<workspace>/.flowforge/              # (auto-created) event log + artifacts
├── STATE.jsonl                     # (override via FLOWFORGE_STATE_DIR)
├── artifacts/<run-id>/             # ralph stderr spools, auditor reports
└── locks/                          # per-phase dispatch serialization
```

---

## Phase graph

A phase graph is a sequence of named phases with explicit gates between them.
Each phase has:

- A `Gate:` line in `PLAN.md` naming a shell script at `gates/<name>.sh`.
- A deliverables table listing files that must land on disk, with a
  **Ralph-able?** column (`yes` if a verifier can deterministically check
  convergence).
- A verifier (a script whose exit code is the pass/fail signal).

The **gate between phases** contract: an auditor-issued `auditor_verdict`
event with `status: "pass"` and cross-vendor provenance (`codex_dispatch_id`
paired with `cross_ref_id`) is required before `advance.mjs` will emit the
`phase_transition` event. No verdict, no advance.

Phases compose: the orchestrator reads `PLAN.md` and `STATE.jsonl` to decide
the current phase, selects a specialist per routing table, and dispatches via
the `Task` tool. Specialists write their own events; the orchestrator is the
only entity that emits `phase_transition`.

---

## Composition with cowork

Flowforge and cowork are **siblings, not parent-child**:

- **Cowork** is a plugin for dispatch-and-review — heavy-reasoning fan-out
  via the `codex_task` MCP tool, best for discrete coding or blind-review
  work.
- **Flowforge** is the phase-graph + Ralph + verifier-library scaffolding
  *that specialists run inside*.
- Ledgers are separate (`~/.cowork/ledger.jsonl` vs the project's
  `STATE.jsonl`) but share a cross-ref convention: `mintCrossRef` in
  `scripts/lib/cross-ref.mjs` returns an ID the auditor attaches to its
  `codex_task` dispatch so later phases can correlate both halves.
- **Graceful degradation:** if cowork is not installed, flowforge still
  runs. The auditor returns a `block` verdict with
  `remediation: "blind_review_unavailable: dependency=cowork"` and the user
  is told exactly what's missing. Builders, Ralph loops, gates, and the log
  all work without cowork.

---

## Commands reference

| Command | Purpose |
|---|---|
| `/flowforge:init <dir> [--force]` | Bootstrap a project: copies `PLAN-template.md`, creates `STATE.jsonl`, `gates/`, `verifiers/{training-time,inference-time,without-groundtruth}/` with README scaffolding. |
| `/flowforge:interview [<dir>]` | Run the upfront interview — drives the conversation that produces a PLAN.md with a machine-verifiable gate on every phase. Run once, at project bootstrap; the rest of the flow is autonomous. |
| `/flowforge:diagnose` | Scan `STATE.jsonl` tail for stuck phases, repeated gate blocks, exhausted Ralph loops, budget overruns. |
| `/flowforge:resume` | Inspect the log tail, identify the current phase, restart from the last completed gate. |
| `/flowforge:budget` | Cost rollup per phase (tokens from Claude + declared `$` cost of external jobs). |

Script-level entry points (used by commands and directly by the orchestrator):

| Script | Purpose |
|---|---|
| `scripts/init.mjs <dir> [--force]` | Backing implementation of `/flowforge:init`. |
| `scripts/interview.mjs <subcommand> [--workspace DIR] ...` | Interview lifecycle CLI: `start`, `question`, `answer`, `draft-phase`, `probe`, `complete`, `abandon`, `skip`, `resume`. The `skip` subcommand bypasses the interview gate for hand-authored PLAN.md workflows. |
| `scripts/dispatch.mjs <phase> [--force <specialist>] [--dry-run]` | Routing decision: picks a specialist per PLAN.md, emits `specialist_dispatch`. |
| `scripts/gate.mjs <gate-name> [--phase NAME]` | Runs `gates/<name>.sh`, emits `gate_pass` / `gate_block` with remediation. |
| `scripts/ralph.mjs <verifier-path> [--max-iter N] [--phase NAME]` | Runs Ralph loop until convergence or exhaustion. |
| `scripts/advance.mjs <from-phase> <to-phase>` | Validates the auditor verdict and emits `phase_transition`. Refuses the first transition unless `interview_complete` or `interview_skipped` is on the log. |
| `scripts/check-verifier-boundaries.sh` | Grep-based check that `inference-time/` verifiers don't import from `training-time/` (and vice versa). |

All scripts honor `FLOWFORGE_STATE_DIR` for the event log location (same
convention as cowork's `COWORK_STATE_DIR`).

---

## Development

```bash
git clone https://github.com/JonathanRosado/flowforge.git
cd flowforge
node --test tests/*.test.mjs      # 365 tests, expected: all pass
node scripts/validate-plugin.mjs  # structural validator, expected: 133/133
```

Requires **Node.js ≥ 20**. Zero runtime dependencies — the plugin runs on `node --test` and standard-library APIs only.

CI (Node 20 + 22 matrix) runs the test suite, the structural validator, and the verifier boundary check on every push and PR.

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for the dev workflow, design principles, and PR checklist.

---

## Gotchas

- **Ralph only applies to machine-verifiable sub-tasks.** If the "done"
  check requires agent judgment (UX review, doc rewording, semantic
  plausibility without a rubric), the deliverable is not Ralph-able —
  mark it `no` in PLAN.md and dispatch a builder or researcher instead.
  Running Ralph on a judgment-requiring verifier just burns iteration
  budget without converging.
- **NFS is not supported for `STATE.jsonl`.** Flowforge relies on
  single-syscall O_APPEND atomicity for the event log. NFS simulates
  O_APPEND client-side and may corrupt the ledger under concurrent
  writers. Keep `FLOWFORGE_STATE_DIR` on a local filesystem.
- **Gate names vs phase names.** The `Gate:` line in PLAN.md references
  `gates/<gate-name>.sh` — the gate name and the phase name are
  independent (e.g., "Phase A — setup" may use `gates/core-primitives.sh`).
  The auditor derives the gate name from the `Gate:` line, not from the
  phase name.
- **Auditor cannot mutate source.** By contract (no `Bash`, no `Write`,
  no `Edit`, no `Task`). If an audit surfaces a needed code change, the
  orchestrator dispatches a builder next — the auditor returns a `block`
  verdict with remediation and stops.
- **`phase_transition` is exclusive to `advance.mjs`.** Dispatch emits
  `specialist_dispatch`; the orchestrator itself only emits
  `phase_transition` via `advance.mjs`, never from a skill. This is a
  hard invariant that `advance.mjs` enforces (refuses without a pass
  verdict carrying both `cross_ref_id` and `codex_dispatch_id`).

---

## Project status

Flowforge is at **v1.1.0 (stable)**. The full loop (init, interview, dispatch, gate, Ralph, auditor-verdict persistence, advance) works end-to-end with 365 passing tests under `node --test tests/*.test.mjs` and the structural validator reports 100% (133 checks). The `hello-phases` example runs green.

See [`PLAN.md`](PLAN.md) for the authoritative build state; this plugin eats its own dog food — flowforge was built in four phases using flowforge itself, with each phase gated by the same contract it exposes to users. [`CHANGELOG.md`](CHANGELOG.md) has the per-release story.

---

## Contributing

Contributions welcome, especially bug reports on real-world phase graphs and feedback from the authoring side. See [`CONTRIBUTING.md`](CONTRIBUTING.md) for the workflow, [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) for community expectations, and [`SECURITY.md`](SECURITY.md) for responsible disclosure. Use the issue templates under `.github/ISSUE_TEMPLATE/` for structured bug reports and feature requests.

The design principles section in `CONTRIBUTING.md` explains why certain requests may be declined even when the code is clean — flowforge is opinionated by intent, and the opinions are load-bearing.

---

## License

[MIT](LICENSE) © 2026 Jonathan Rosado.
