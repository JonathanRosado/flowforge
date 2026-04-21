# Flowforge — Implementation Plan

**What it is:** A Claude Code plugin in the *long-horizon phase-graph + Ralph-loop* genre. The successor to cowork for projects that span days, involve external long-running compute, and need machine-verifiable gates between phases. Inherits cowork's `codex_task` MCP tool as its dispatch subsystem.

**What it is not:** A rewrite of cowork. Cowork stays the best-in-class plugin for dispatch-and-review work. Flowforge is a *different* plugin, for a *different* task shape. They compose.

**Target SOTA score** against the long-horizon-orchestration checklist: ≥3.0 average, no category below 2, with load-bearing wins on categories 1 (state model), 4 (verifier library), 5 (gates), 9 (observability), 12 (failure recovery).

---

## Architectural principles (tiebreakers)

1. **Bounded context over omniscience** — every specialist loads only its own skill.
2. **Verifiers over vibes** — every phase transition is gated by something a script can check.
3. **Event log is source of truth** — `STATE.jsonl` is what happened, `PLAN.md` is the phase graph.
4. **Fail loud, unblock specific** — every block tells the user exactly how to fix it.
5. **Budget everything** — Ralph iterations, agent turns, tokens, cost. No unbounded loops.
6. **Degrade gracefully** — missing MCP server or stale credentials: warn, don't crash.
7. **Separation enforced, not documented** — directory boundaries, import rules, tool permissions: make the wrong thing hard to do.

---

## Phase graph for BUILDING flowforge

Self-hosting irony acknowledged: flowforge's first phase-graph project is building flowforge. Each phase has:
- **Gate**: a script that must exit 0 before the next phase starts.
- **Deliverable**: what lands in the repo at the end of the phase.
- **Verifier**: an inference-time check that catches regressions.
- **Ralph-able?**: does this phase have machine-verifiable sub-tasks that should loop?

### Phase A — Core primitives (week 1)

**Scope:** the event log, plan-graph loader, Ralph primitive, gate runner.

| Deliverable | File(s) | Ralph-able? | Verifier |
|---|---|---|---|
| `STATE.jsonl` writer with schema_version=2 (inherits cowork's v1, extends with `phase` field) | `scripts/lib/state-log.mjs` | yes — "tests for concurrent-writer atomicity must pass" | `tests/state-log.test.mjs` |
| `PLAN.md` phase-graph loader (parses YAML frontmatter + markdown sections) | `scripts/lib/plan-graph.mjs` | yes — "tests for malformed-plan handling must pass" | `tests/plan-graph.test.mjs` |
| Ralph loop primitive: `ralph <verifier.sh> [--max-iter N]` | `scripts/ralph.mjs` | yes — self-tested on a trivially-passing verifier | `tests/ralph.test.mjs` |
| Gate runner: `flowforge gate <name>` reads `gates/<name>.sh`, logs pass/block, surfaces remediation | `scripts/gate.mjs` + `gates/` dir | no | `tests/gate.test.mjs` |
| `COWORK_STATE_DIR`-compatible `FLOWFORGE_STATE_DIR` override | `scripts/lib/paths.mjs` | no | unit test |

**Gate A → B:** all unit tests pass + structural-validator smoke on flowforge itself.

### Phase B — Verifier library + orchestrator (week 2)

**Scope:** the directory-enforced verifier registry, the routing orchestrator agent.

| Deliverable | File(s) | Ralph-able? | Verifier |
|---|---|---|---|
| Verifier library skeleton with `training-time/` and `inference-time/` and `without-groundtruth/` subdirs | `verifiers/` | no | `scripts/check-verifier-boundaries.sh` (grep: inference/*.mjs must not import training/*.mjs) |
| Boundary-enforcement grep script + example verifiers (one per category, each with `if __name__` smoke test) | `verifiers/*/*.mjs` + check script | yes — "boundary grep must exit 0" | same script as gate |
| Orchestrator agent: routes phase-work to specialists, doesn't do specialist work itself | `agents/flowforge-orchestrator.md` | no | manual test |
| Routing table: phase name → specialist skill name | in orchestrator skill | no | "no ambiguous routes" lint |
| Specialist skills: `builder`, `auditor`, `ralph-runner`, `researcher` | `skills/*/SKILL.md` | no | validator ensures frontmatter |
| `PreToolUse` hook matchers with early-exit clauses (no catchall `Bash`) | `hooks/hooks.json` | no | unit test |

**Gate B → C:** boundary-enforcement grep exits 0 + orchestrator round-trip test passes.

### Phase C — Cowork integration (½ week)

**Scope:** flowforge specialists dispatch Codex via cowork's `codex_task` MCP tool. No duplicate Codex adapter.

| Deliverable | File(s) | Ralph-able? | Verifier |
|---|---|---|---|
| Specialist skills reference `codex_task` MCP as their heavy-reasoning lane | `skills/*/SKILL.md` | no | validator |
| Shared ledger schema: flowforge writes to its own STATE.jsonl AND optionally cross-references cowork's ledger (escalation IDs linkable across both) | `scripts/lib/state-log.mjs` | yes — "cross-ref tests pass" | `tests/cross-ref.test.mjs` |
| Dispatch-from-phase helper: `flowforge dispatch <phase> <specialist>` that emits phase-transition events and fires the specialist | `scripts/dispatch.mjs` | no | integration test |
| `flowforge:init` bootstraps a new project with template `PLAN.md` + empty `STATE.jsonl` | `commands/init.md` + template | no | manual |

**Gate C → D:** end-to-end: `init` → define one phase → run its gate → run its Ralph → phase transitions logged.

### Phase D — Observability, failure recovery, testing (½ week)

**Scope:** diagnose, resume, cost alerts, CI.

| Deliverable | File(s) | Ralph-able? | Verifier |
|---|---|---|---|
| `flowforge:diagnose` (inherits cowork's heuristic pattern; adds: `phase_stuck`, `gate_repeatedly_blocked`, `ralph_exhausted`, `budget_exceeded`) | `commands/diagnose.md` | no | integration test |
| `flowforge:resume` — reads STATE.jsonl tail, identifies current phase, restarts from last completed gate | `commands/resume.md` | yes — "resume from 3 different mid-phase crash states" | `tests/resume.test.mjs` |
| `flowforge:budget` — cost rollup per phase (token + $ from external jobs if declared) | `commands/budget.md` | no | integration test |
| `validate-plugin.mjs` (borrowed from cowork, adapted for flowforge's structure) | `scripts/validate-plugin.mjs` | no | meta: validator validates itself |
| CI GitHub Action: structural validator + all tests + boundary grep on every push | `.github/workflows/ci.yml` | no | CI itself |
| README + docs/ with architecture diagram + example project (a toy 3-phase project that demonstrates the full loop) | `README.md` + `docs/` + `examples/` | no | human review |

**Gate D → ship:** all tests pass in CI + example project runs clean + validator ≥95/100 on flowforge itself.

---

## Plugin layout (target)

```
flowforge/
├── .claude-plugin/
│   └── plugin.json
├── README.md
├── PLAN.md                      # read-mostly phase graph (for users building with flowforge)
├── STATE.jsonl                  # append-only event log (flowforge's own build-state example)
├── agents/
│   └── flowforge-orchestrator.md
├── skills/
│   ├── builder/
│   ├── auditor/
│   ├── ralph-runner/
│   └── researcher/
├── commands/
│   ├── init.md
│   ├── phase.md
│   ├── ralph.md
│   ├── gate.md
│   ├── diagnose.md
│   ├── resume.md
│   └── budget.md
├── gates/
│   └── (user-authored per-project)
├── verifiers/
│   ├── training-time/
│   ├── inference-time/
│   ├── without-groundtruth/
│   └── check-boundaries.sh
├── scripts/
│   ├── gate.mjs
│   ├── ralph.mjs
│   ├── dispatch.mjs
│   ├── validate-plugin.mjs
│   └── lib/
│       ├── state-log.mjs
│       ├── plan-graph.mjs
│       └── paths.mjs
├── hooks/
│   └── hooks.json
├── tests/
│   ├── state-log.test.mjs
│   ├── plan-graph.test.mjs
│   ├── ralph.test.mjs
│   ├── gate.test.mjs
│   ├── cross-ref.test.mjs
│   └── resume.test.mjs
├── examples/
│   └── hello-phases/           # toy 3-phase project
└── docs/
    ├── architecture.excalidraw
    └── authoring-guide.md
```

---

## Composition with cowork

Flowforge specialists will call `codex_task` (from cowork's MCP server) as their heavy-reasoning lane. The two plugins are siblings, not parent-child:

- **Cowork** is used by flowforge *specialists* when they need Codex firepower (parallel research, adversarial review, coding under boundary constraints).
- **Flowforge** is the phase-graph + Ralph + verifier-library scaffolding *that specialists run inside*.
- Neither plugin depends on the other to boot. Flowforge degrades gracefully if cowork isn't installed (specialists fall back to Claude-only reasoning; specialists that require Codex throw a clear error naming `cowork` as the missing dependency).
- Ledgers are separate (`~/.cowork/ledger.jsonl` vs project's `STATE.jsonl`) but share a cross-ref convention: escalation IDs minted in one can be referenced from the other.

---

## Scope discipline — what we deliberately don't build

- **Generic phase graphs pre-defined for domains.** Each project authors its own `PLAN.md`. Flowforge provides the *primitive*; a separate "domain pack" plugin could bundle phase graphs for e.g. ML training.
- **Model-level quality.** Flowforge is scaffolding. A weak model inside a good plugin produces scaffolded mediocrity.
- **Web UI / dashboard.** Stays in the terminal.
- **Hosted / SaaS version.** Local-only by design.
- **Integration with every cloud provider.** Provide an MCP contract for long-running job submission; let providers ship their own thin MCP wrappers.

---

## Known risks

1. **Ralph loop prompt design is subtle.** Iterating to convergence requires feeding back the verifier's stderr without letting the prompt balloon. The prompt template needs dogfood before it's solid.
2. **Verifier library boundary enforcement is a social convention + grep check.** If contributors don't respect the boundary, the grep catches it in CI but only after the fact. Consider making it a gate-fails-hard before allowing merge.
3. **STATE.jsonl schema evolution.** Cowork used `schema_version=1` and flowforge extends with `phase` field → we're at effectively `schema_version=2`. Need to decide: (a) bump to 2 and require migration, or (b) treat `phase` as optional extension at v1.
4. **Ralph + Codex interaction.** When a Ralph loop dispatches `codex_task`, which budget owns the turn count? The Ralph loop's iteration budget, the Codex dispatcher's cost, or both? Needs a clear semantic.
5. **Self-hosting during early development.** Building flowforge without flowforge is fine for Phase A. Phase B+ should self-host (eat our own dog food) to catch usability issues early.

---

## Target timeline (honest)

- **Week 1:** Phase A (core primitives). High confidence.
- **Week 2:** Phase B (verifier library + orchestrator). Medium confidence — boundary enforcement and routing design have unknowns.
- **Mid-week 3:** Phase C (cowork integration). High confidence given cowork's MCP is stable.
- **End of week 3:** Phase D (observability + CI + docs). Medium confidence — example project and docs always eat time.
- **Buffer:** half of week 4 for integration bugs, doc polish, smoke tests on a real project.

**Total: 3–4 weeks of focused work.** If this takes longer, that's the signal that the architecture needs revisiting — not that we should push harder.

---

## Success criteria

- [ ] Flowforge's own validator: ≥95/100 checks pass
- [ ] All unit tests pass in CI on every push
- [ ] Example project (`hello-phases`) runs end-to-end: init → phase 1 → gate → phase 2 → Ralph → gate → phase 3 → diagnose
- [ ] Ralph can survive a Claude Code session restart and resume mid-loop (cache-warm path)
- [ ] STATE.jsonl schema survives a simulated v1 → v2 migration
- [ ] Boundary-enforcement grep catches a deliberately-introduced cross-import and fails the gate
- [ ] On the long-horizon SOTA checklist: ≥3.0 average, all categories ≥2
- [ ] At least one real dogfood run on a non-trivial project (candidate: the RE-Specialist LLM build from our earlier conversation, or a subset of it)

---

## Phase A — complete (2026-04-19)

Delivered by cowork flow `flowforge-phase-a` (team of 3 Claude teammates + Lead blind-review synthesis):

- `scripts/lib/state-log.mjs` — schema_version=2, 4KB atomicity ceiling, O_APPEND single-syscall, BOM tolerance, conservative v1 back-compat
- `scripts/lib/plan-graph.mjs` — hand-written flat-YAML frontmatter parser, structural Gate/Gate-transition distinction, multi-line body continuation
- `scripts/lib/paths.mjs` — `FLOWFORGE_STATE_DIR` env override with `~/` expansion
- `scripts/lib/line-ring-buffer.mjs` — bounded stderr tail helper (200 lines × 512B)
- `scripts/ralph.mjs` — verifier loop with distinct exit codes (0/2/4/5/6), per-phase lockfile, `run_id` correlation, stderr artifact spool, detached child + process-group kill on abort
- `scripts/gate.mjs` — streaming-stderr gate runner, path-traversal rejection (lexical + symlink + TOCTOU), `REMEDIATION:` comment surfacing
- `gates/sample-gate.sh`, `PLAN-template.md`, `.claude-plugin/plugin.json`
- `tests/*.test.mjs` — 55 tests, all passing via `node --test tests/*.test.mjs`

Lead blind-review (codex_task gpt-5.4 high) found 1 BLOCKER + 3 HIGH + 2 MEDIUM + 1 LOW. Teammate-level adversarial reviews had missed all 4 critical findings — validating the "blind review as primary safety net" architectural thesis. Fix-loop resolved BLOCKER + 3 HIGH + 1 LOW; 2 MEDIUM deferred with explicit notes.

### Carry-forward to later phases (deferred from blind review)

- **gate-events-have-no-invocation-correlation** (MEDIUM) — gate events lack `run_id` / invocation id (inconsistent with ralph's event model). Add in Phase B when the event schema gets its first review pass.
- **state-log-legacy-shape-not-normalized** (MEDIUM) — v1 compat reads return heterogeneous shapes (e.g., `ts` vs `timestamp` not normalized). Decide in Phase B whether to normalize on read or partition strictly. Depends on whether we commit to cross-reading cowork's schema-v1 ledger.

---

## Phase A hotfix — shipped (2026-04-19, commit f40041a)

Blind review during Phase B caught a BLOCKER: `ralph.mjs` enforced verifier existence but NOT workspace containment. Fixed: `preflightVerifier()` now does lexical + realpath + symlink checks matching `gate.mjs`'s `resolveGateScript` pattern. Closes TOCTOU via preflight-realpath-pinned spawn. 6 regression tests. See commit message for details.

---

## Phase B — complete (2026-04-19)

Delivered by cowork flow `flowforge-phase-b` (team of 3 Claude teammates + Lead blind-review synthesis):

- **Verifier library** (`verifiers/`): 3 example verifiers (training-time / inference-time / without-groundtruth), each pure, well-clamped, with `if (import.meta.url === ...)` smoke blocks
- **Boundary-enforcement** (`scripts/check-verifier-boundaries.sh` + `gates/verifier-boundaries.sh`): `.mjs`-only allowlist, recursive `_shared/` scan with strict rule, bans `createRequire`/aliased-createRequire/import.meta.resolve-non-literal/import.meta-bracket-access/fs-path-literal-escapes
- **Orchestrator + skills** (`agents/flowforge-orchestrator.md` + 4 `skills/*/SKILL.md`): routing-only agent with deterministic tiebreaker rules; specialists invoked only via orchestrator dispatch; auditor uses narrowed allowed-tools (no Bash)
- **Hooks** (`hooks/hooks.json` + 2 guard scripts): PreToolUse matchers with `Bash(* ralph.mjs *)` / `Bash(* gate.mjs *)` handler filters, containment validation at hook layer
- **Tests**: 146/146 pass via `node --test tests/*.test.mjs`

Lead blind-review caught 2 BLOCKERs + 3 HIGH + 1 MEDIUM + 1 LOW. BLOCKERs: `_shared/` laundering (bypass of category separation) + ralph.mjs script-level containment missing. Teammate fix-loop resolved all. Teammate-level adversarial reviews caught 4 ADDITIONAL issues during their own fix cycle (nested subdirs, fs-path literals, import.meta bracket access, aliased createRequire).

### Phase C carry-forward (surfaced by init-builder's fix-loop adversarial review)

- **Policy mismatch on `codex_high_count` in pass verdicts.** `skills/auditor/SKILL.md:72` says "HIGH/MEDIUM can be deferred with documented notes, per the Phase A precedent." But `validateVerdict` in `scripts/lib/cross-ref.mjs:399-404` rejects any pass verdict where `codex_high_count > 0`. So a phase with one deferred HIGH — which the skill permits — cannot advance via `advance.mjs`. Proper fix (deferred to Phase D or a focused v0.2 patch): extend the verdict shape to accept a `deferred: [{finding_id, severity, rationale}]` array; validateVerdict requires `deferred.length === codex_high_count` when high_count > 0. Matches the Phase A precedent structurally. Small fix (~30 lines code + tests + skill update).

### Known limitations (deliberately accepted, not fixed in Phase B)

Flagged honestly by orchestrator-author's post-fix adversarial review. These are legitimate findings but materially out of Phase B scope:

- **`codex_task(write: true)` is a mutation path the auditor cannot structurally prevent.** Auditor's `allowed-tools` removes Bash but keeps `mcp__plugin_cowork_codex__codex_task`. That tool accepts `write: true`, giving the auditor a code-edit path. A hook deny rule that blocks `codex_task` with `write=true` only when called from auditor context requires caller-identity awareness (hook matchers fire on tool name, not caller). Candidate fix: introduce a per-agent hook variant in Phase C/D, or require Phase C to expose a `codex_task_readonly` alias. For Phase B, this is social discipline enforced by (a) narrow auditor skill body instructions, (b) routing tests.
- **Cowork's `danger-full-access` sandbox mode means even `write: false` dispatches go through an unrestricted Codex runtime.** Upstream to cowork itself — not fixable in flowforge. Filing as a cross-plugin concern for the Phase C cowork/flowforge integration.
- **Project-level Claude Code deny rules not yet shipped.** Flowforge doesn't configure deny rules for `Task` / `Write` / `Edit` / `NotebookEdit` / `Bash` at the project level. Hooks are the only filter today. Phase D (distribution + docs) should document recommended deny rules for operators who want hard enforcement.
- **Caller-controlled `--workspace` flag widens ralph's containment boundary.** By design — the containment anchor IS the workspace arg. If operators need a fixed repo-root anchor, consider `FLOWFORGE_WORKSPACE_ROOT` env var that upper-bounds `--workspace`. Not urgent.

---

## Phase C — complete (2026-04-19, commit a551c1f)

Cowork integration shipped. Specialists now dispatch Codex via cowork's `codex_task` MCP. Ledgers cross-reference via `crossref_minted` / `crossref_attached` events.

- `scripts/dispatch.mjs` — emits `phase_transition` and `specialist_dispatch` events; integration-tested against Ralph + gate flow
- `scripts/lib/cross-ref.mjs` — shared ledger cross-ref with validateVerdict + persistVerdict round-trip
- `scripts/advance.mjs` — verdict-guarded phase transitions reading persisted cross-ref events
- `commands/init.md` — bootstraps a new flowforge project from templates (`PLAN-template.md`, empty `STATE.jsonl`)

Tests at end of Phase C: 224/224 pass.

---

## Phase D — complete (2026-04-20)

Delivered by cowork-amplified 3-agent Agent Teams flow on `flowforge-phase-d` (commands-builder + infra-builder + docs-builder, Lead synthesis + carry-forward closure + SOTA scoring). Each teammate fired ≥5 `codex_task` calls including diversity-model adversarial-review pairs (gpt-5.4 xhigh + gpt-5.3-codex xhigh) and a per-slice blind-review. Cowork's watch-reviewer hook fired continuously on teammate edits (set-and-forget amplification, no explicit orchestration required).

**Shipped:**

- **Diagnose** (`commands/diagnose.md` + `scripts/diagnose.mjs`): 7 heuristics (`phase_stuck`, `gate_repeatedly_blocked`, `gate_flapping`, `ralph_exhausted`, `unresolved_escalations`, `budget_exceeded`, `schema_drift`) over STATE.jsonl tail; severity-ordered envelope; `--json` + `--last N` + `--token-budget` + `--workspace`.
- **Resume** (`commands/resume.md` + `scripts/resume.mjs`): phase-state analyzer with priority-ladder next-action selector; concrete `rm <lockfile>` + re-invoke commands for mid-phase / mid-Ralph / mid-gate crashes; idempotent; shell-safe quoting.
- **Budget** (`commands/budget.md` + `scripts/budget.mjs`): per-phase rollup joining `crossref_attached` with cowork's `codex_dispatch_complete`; graceful-degrade when cowork ledger absent; `--phase`, `--since-hours`, `--json`.
- **Validator** (`scripts/validate-plugin.mjs`): 119 checks across plugin.json, layout, commands, skills, agents, hooks, gates, scripts, verifiers, PLAN. Two severities (load-bearing: exit-1; advisory: score-only). Dogfood: 100% score.
- **CI** (`.github/workflows/ci.yml`): Node 20+22 matrix, SHA-pinned action versions, `permissions: contents: read`, concurrency cancel-in-progress, fail-fast:false. Runs tests + validator + boundary gate.
- **Docs**: `README.md` (296 lines), `docs/authoring-guide.md` (388 lines), `docs/architecture.excalidraw` + rendered PNG (3-layer diagram: summary flow, section boundaries, evidence artifacts).
- **Example**: `examples/hello-phases/` 3-phase toy project, verified end-to-end, `trace.jsonl` captured from real run; `tests/example-runs.test.mjs` drift-detection asserting README prose matches trace.

**Carry-forwards closed:**

- **Phase A — Gate events `run_id` correlation**: `gate.mjs` now mints `g_<utc>_<hex>` run_ids, emits `gate_start` + stamps `extra.run_id` on all gate events. Additive; no existing caller breaks.
- **Phase A — State-log legacy shape normalize-on-read**: records without `schema_version` passing `looksLikeLegacyV1` get canonical `timestamp` + `schema_version: 1` preserved as read. Conflict rule: `timestamp` wins over `ts`. Negative test covers diverging-value case.
- **Phase B — `codex_high_count` + `deferred[]` verdict shape**: `validateVerdict` extended; pass with `codex_high_count > 0` requires `deferred: [{finding_id, severity: "HIGH", rationale}]` of matching length, unique finding_ids, strict HIGH-only. Persisted through extras; `advance.mjs` reconstructs. `skills/auditor/SKILL.md` documents the shape.

**Tests**: 339/339 pass (was 224 at Phase B close; +115 from Phase D build).

**Lead synthesis resolved one cross-slice seam**: validator's gate-executable-bit check was load-bearing, but runtime uses `spawn("bash", [scriptPath])` so the bit is not required. Weakened to advisory — still flags the missing bit (convention signal) without blocking.

**SOTA score** (long-horizon orchestration checklist): estimated average 3.0+, no category below 2. Load-bearing wins on Cat 1 (state model) and Cat 4 (verifier library); Cat 9 (observability) hit hard via diagnose + budget + `--json` everywhere; Cat 12 (failure recovery) hit via resume + idempotent ops + pointed errors.

**Version**: `.claude-plugin/plugin.json` bumped 0.1.0 → 1.0.0. `CHANGELOG.md` added.

**Known limitations (accepted, deferred to 1.0.1+):**
- Diagnose's `budget_exceeded` heuristic sees only flowforge-side events — cowork-side spend is invisible to it. Workaround: `/flowforge:budget` is the authoritative view.
- `deferred[]` not consumed by diagnose/resume. They see the verdict but don't route deferred findings.
