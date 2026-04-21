# Changelog

## 1.1.0 — 2026-04-21

Adds the **interview phase** — the one-shot upfront conversation that
front-loads every human decision into a PLAN.md with machine-verifiable
gates. After the interview closes, the rest of the run is autonomous
(no mid-phase human checkpoints, by design).

### What ships

- `scripts/interview.mjs` — CLI backend with nine subcommands (`start`,
  `question`, `answer`, `draft-phase`, `probe`, `complete`, `abandon`,
  `skip`, `resume`). Writes every Q&A, draft, and probe to `STATE.jsonl`
  for full auditability. `complete` validates invariants (every phase
  has a gate; every `ralph_able` deliverable has a verifier; every
  low-confidence phase has a confirmed probe) and renders `PLAN.md`
  atomically. Deliverables that exceed the 4KB ledger-line ceiling spill
  to `<stateDir>/artifacts/interview/<phase-id>.deliverables.json`.
- `skills/interviewer/SKILL.md` — conversational protocol: elicit scope,
  decompose into phases, grill on Ralph-ability ("if I claimed this phase
  was done, what command returns 0 iff I'm right?"), draft gates with
  calibrated confidence, probe low-confidence gates against concrete
  examples, refuse to close on non-verifiable phases (abandon honestly
  instead of hallucinating).
- `commands/interview.md` — `/flowforge:interview [<dir>]` slash command;
  runs a `resume` preflight then invokes the `interviewer` skill.
- `scripts/advance.mjs` — first `phase_transition` now refuses unless the
  log carries `interview_complete` or `interview_skipped`. Subsequent
  transitions are unaffected (gate fires once). `interview_abandoned`
  keeps advance blocked with a dedicated remediation message.
- `scripts/init.mjs` — updated "Next:" hint points at `/flowforge:interview`;
  hand-authored workflow documented via `interview.mjs skip`.
- `scripts/validate-plugin.mjs` — adds `interviewer` to the required-skill
  set with partition `{requires: [Read, Write, Edit, Bash], forbids: [Task]}`.
- `examples/hello-phases/` — walkthrough updated to include `interview.mjs
  skip` between init and dispatch (the example ships a hand-authored
  PLAN.md, so skip is the correct flow). `trace.jsonl` regenerated.

### Event types added

- `interview_started` — workspace + initial goal.
- `interview_question` / `interview_answer` — Q&A Q-ids, topic taxonomy,
  dialogue-vs-direct mode, turn count.
- `interview_draft_phase` — per-phase proposal with `phase_id`, `name`,
  `gate`, `confidence`, optional `description`, optional inline or
  artifact-spilled `deliverables`.
- `interview_probe` — concrete gate scenarios the user confirmed.
- `interview_complete` — PLAN.md path + `phase_count` + observed minimum
  confidence. Unblocks `advance.mjs`.
- `interview_abandoned` — with `reason` and optional `suggested_tool`.
  Blocks `advance.mjs`.
- `interview_skipped` — with `reason` and `plan_md_source` (one of
  `hand-authored` / `imported` / `example`). Unblocks `advance.mjs`.

### Tests

- `tests/interview.test.mjs` — 26 new tests covering lifecycle CLI,
  validation paths, artifact spill, programmatic API, and all four
  advance-gate branches (missing, complete, skipped, abandoned, and the
  "first-only, idempotent after" invariant).
- Existing tests updated to seed `interview_skipped` where they exercise
  advance without going through the interview (integration, cross-ref,
  example-runs).

### Backward compatibility

- Projects with a pre-existing `phase_transition` on the log bypass the
  interview gate trivially (the gate only fires on the *first* transition).
- Projects with a hand-authored PLAN.md and no prior transitions can
  bypass the gate with `node scripts/interview.mjs skip --workspace <dir>
  --reason <why>`. The bypass is logged, so it stays visible in `diagnose`
  / `resume`.
- Validator: `interviewer` is required. Projects that deleted the skill
  directory will fail structural validation.

---

## 1.0.0 — 2026-04-20

First shippable release. Completes the four-phase build plan (A–D).

### What ships

**Core primitives (Phase A):**
- `scripts/lib/state-log.mjs` — append-only `STATE.jsonl` writer, `schema_version=2`, 4KB atomicity ceiling, BOM tolerance, legacy v1 normalize-on-read (`ts` → `timestamp` canonicalization, schema_version preserved as read)
- `scripts/lib/plan-graph.mjs` — `PLAN.md` loader (YAML frontmatter + markdown phase sections)
- `scripts/lib/paths.mjs` — `FLOWFORGE_STATE_DIR` env override with `~/` expansion
- `scripts/ralph.mjs` — iteration loop primitive, `MAX_ITER` budget default 50, distinct exit codes, per-phase lockfile, `run_id` correlation, stderr tail feedback, workspace containment (lexical + realpath + symlink)
- `scripts/gate.mjs` — gate runner invoking `bash <script>`, streaming stderr, `REMEDIATION:` hint surfacing, path-traversal rejection, `run_id` correlation on `gate_start` / `gate_pass` / `gate_block` / `gate_error`

**Verifier library + orchestrator (Phase B):**
- `verifiers/` — 3 buckets (`training-time/`, `inference-time/`, `without-groundtruth/`) with asymmetric boundary rules grep-enforced by `gates/verifier-boundaries.sh`
- `agents/flowforge-orchestrator.md` — routing-only agent; specialists invoked only via orchestrator dispatch; deterministic tiebreaker rules
- `skills/{builder,auditor,ralph-runner,researcher}/SKILL.md` — specialist surface with per-role `allowed-tools` partition enforced by validator (builder requires Write/Edit/Bash; auditor forbids Write/Edit/Bash/NotebookEdit/Task; ralph-runner forbids Write/Edit/NotebookEdit)
- `hooks/hooks.json` — `PreToolUse` matchers with `Bash(* ralph.mjs *)` / `Bash(* gate.mjs *)` handler filters + containment validation

**Cowork integration (Phase C):**
- `scripts/dispatch.mjs` — `phase_transition` + `specialist_dispatch` emitters
- `scripts/lib/cross-ref.mjs` — shared-ledger cross-ref shape (`crossref_minted` / `crossref_attached`) linking flowforge events to cowork `codex_dispatch_complete` rows
- `scripts/advance.mjs` — verdict-guarded phase transitions with `codex_high_count` / `deferred[]` invariants
- `commands/init.md` — bootstraps a new flowforge project from templates

**Observability + CI + docs (Phase D):**
- `commands/diagnose.md` + `scripts/diagnose.mjs` — 7 heuristics (`phase_stuck`, `gate_repeatedly_blocked`, `gate_flapping`, `ralph_exhausted`, `unresolved_escalations`, `budget_exceeded`, `schema_drift`), severity-ordered envelope, `--json` + `--last N`
- `commands/resume.md` + `scripts/resume.mjs` — reads state tail, identifies current phase, priority-ladder next-action selector with concrete `rm <lockfile>` + re-invoke hints for mid-phase / mid-Ralph / mid-gate crashes; shell-safe quoting
- `commands/budget.md` + `scripts/budget.mjs` — per-phase cost rollup; joins `STATE.jsonl` `crossref_attached` with cowork's `codex_dispatch_complete`; graceful-degrade when cowork ledger absent (caveats reported, flowforge-side counts still land)
- `scripts/validate-plugin.mjs` — structural validator, 119 checks, two severities (load-bearing: exit-1; advisory: score-only); dogfood: 100% on flowforge itself
- `.github/workflows/ci.yml` — Node 20+22 matrix, SHA-pinned action versions, runs tests + validator + boundary gate
- `README.md` + `docs/authoring-guide.md` + `docs/architecture.{excalidraw,png}`
- `examples/hello-phases/` — 3-phase toy project, verified end-to-end, `trace.jsonl` captured from a real run
- `tests/example-runs.test.mjs` — drift-detection asserting README prose matches captured trace

**Tests:** 339 passing via `node --test tests/*.test.mjs`.

### Phase A carry-forwards (closed in Phase D)

- **Gate events now carry `run_id`** — closes the "Phase A blind review MEDIUM" (gate events were missing correlation IDs present on Ralph events). Additive; no existing caller sees breakage.
- **State-log legacy shape normalize-on-read** — records without `schema_version` that pass `looksLikeLegacyV1` now get canonical `timestamp` field (prefers `timestamp` when both present; `schema_version` preserved at 1). Alternative ("partition strictly") rejected as too costly for readers.

### Phase B carry-forwards (closed in Phase D)

- **`codex_high_count` + `deferred[]` pass-verdict shape** — resolves the "auditor skill says HIGH can be deferred but validator rejects the pass" mismatch. Pass verdicts with `codex_high_count > 0` now require `deferred: [{finding_id, severity:"HIGH", rationale}]` array; length must match the count; `finding_id`s must be unique; `severity` must be `"HIGH"` (no BLOCKER/MEDIUM/LOW). Persisted through ledger round-trip; `advance.mjs` reconstructs.

### Not in this release (deferred)

- **Diagnose's `budget_exceeded` heuristic is flowforge-side-only.** Production spend lives in cowork's ledger; the heuristic is often blind in practice. Fix path: diagnose calls `budget.mjs` internally or cross-loads the cowork ledger. Workaround: run `/flowforge:budget` directly — it's the authoritative view.
- **`deferred[]` not yet consumed by `diagnose` / `resume`.** They see the verdict but don't route deferred findings. Future version.
- **Gate executable-bit check is advisory, not load-bearing.** Runtime uses `spawn("bash", [scriptPath])` so the bit isn't required. `chmod +x` is still the recommended convention — the validator flags without blocking.

### Known scope — what flowforge is not

- Not a workflow engine. Projects author their own `PLAN.md`; flowforge provides primitives.
- Not a hosted service. Local-only.
- Not a cloud-provider integrator. The long-running-job contract is an MCP shape; providers ship their own wrappers.
- Not a replacement for cowork. Flowforge composes with cowork: specialists dispatch Codex via cowork's `codex_task` MCP tool. Flowforge boots and runs without cowork (specialists requiring Codex fail with a clear "cowork not installed" error; they don't crash).

Upstream composition: cowork 1.0.1 is the recommended sibling plugin for Codex dispatch.
