# hello-phases — end-to-end flowforge walkthrough (under 3 min)

A toy three-phase project that exercises every primitive:
**init → dispatch → gate → ralph → auditor verdict → advance**. Uses a
self-seeding verifier so Ralph converges on iteration 1, keeping the
walkthrough short and deterministic.

---

## The full flow (one copy-paste block)

Run from the flowforge plugin root.

```bash
# Fresh isolated workspace.
WS=$(mktemp -d -t hello-phases-XXXX)
export WS
# Keep the event log at the top of $WS so step 5 can see what init + gate
# + ralph wrote (without this, events land under $WS/.flowforge/ and the
# persistVerdict call below would write to a different file).
export FLOWFORGE_STATE_DIR="$WS"

# 1. init — lays down PLAN.md, STATE.jsonl, gates/, verifiers/
node scripts/init.mjs "$WS"

# Overlay this example's phases on the init scaffold.
cp examples/hello-phases/PLAN.md "$WS/PLAN.md"
cp examples/hello-phases/gates/*.sh "$WS/gates/"
cp examples/hello-phases/verifiers/without-groundtruth/hello.mjs \
   "$WS/verifiers/without-groundtruth/hello.mjs"

# 2. dispatch — emits specialist_dispatch (routing decision, NOT a phase transition)
node scripts/dispatch.mjs "Phase A — setup" --workspace "$WS"

# 3. gate — runs gates/setup.sh; emits gate_pass
node scripts/gate.mjs setup --workspace "$WS"

# 4. ralph — loops hello.mjs until it converges (iteration 1 here);
#    emits ralph_start + ralph_iteration + ralph_complete
node scripts/ralph.mjs "$WS/verifiers/without-groundtruth/hello.mjs" \
  --workspace "$WS" --phase phase-b --max-iter 3

# 5. Synthesize an auditor verdict. In a real project the `auditor`
#    specialist produces this via a blind Codex review; here we shortcut
#    via a one-liner that mints a valid cross-ref and calls persistVerdict.
node -e '
import("./scripts/lib/cross-ref.mjs").then(({persistVerdict, mintCrossRef}) => {
  const ref = mintCrossRef({phase:"phase-a", event_type:"blind_review", caller:"auditor"});
  persistVerdict(process.env.WS + "/STATE.jsonl", {
    verdict: "pass",
    phase: "phase-a",
    gate_name: "setup",
    gate_exit_code: 0,
    codex_blocker_count: 0,
    codex_high_count: 0,
    codex_dispatch_id: "demo-codex-task-id",
    cross_ref_id: ref.flowforge_id,
  });
  console.log("auditor verdict persisted: cross_ref=" + ref.flowforge_id);
});
'

# 6. advance — emits phase_transition (gated on the pass verdict above)
node scripts/advance.mjs phase-a phase-b --workspace "$WS"
```

Expected terminal output for the sequence above:

```
flowforge initialized at /tmp/hello-phases-XXXX
...
# Dispatch plan
phase: Phase A — setup
specialist: builder
...
gate 'setup' PASS
ralph converged on iteration 1
auditor verdict persisted: cross_ref=lfy1h2a-abcdef
advanced phase-a -> phase-b (verdict_ref=2026-..., cross_ref=lfy1h2a-abcdef)
```

---

## The event log at the end

Tail `$WS/STATE.jsonl` (one JSON object per line; fields abbreviated):

```
{"event_type":"project_initialized", ...}
{"event_type":"specialist_dispatch",  "extra":{"specialist":"builder", ...}}
{"event_type":"gate_pass",            "extra":{"gate_name":"setup"}}
{"event_type":"ralph_start",          "extra":{"run_id":"r_..."}}
{"event_type":"ralph_iteration",      "extra":{"iter_num":1,"verifier_exit_code":0}}
{"event_type":"ralph_complete",       "extra":{"iter_num":1}}
{"event_type":"auditor_verdict",      "extra":{"status":"pass","cross_ref_id":"..."}}
{"event_type":"phase_transition",     "extra":{"from_phase":"phase-a","to_phase":"phase-b", ...}}
```

**Critical invariant:** `phase_transition` comes from `advance.mjs`, not
from `dispatch.mjs`. Dispatch only emits `specialist_dispatch`. Advance
refuses unless the prior phase has a pass auditor_verdict carrying both
`cross_ref_id` and `codex_dispatch_id` (cross-vendor provenance).

---

## What each file does

| File | Role |
|---|---|
| `PLAN.md` | Three-phase plan flowforge reads via `plan-graph.mjs`. |
| `gates/setup.sh` | Phase A gate — trivially passes when PLAN.md exists. |
| `gates/run.sh` | Phase B gate — passes when `artifacts/hello.txt` exists and contains "hello". |
| `gates/verify.sh` | Phase C gate — runs the scorer and checks the score is 1.0. |
| `verifiers/without-groundtruth/hello.mjs` | Dual-mode: Ralph verifier (self-seeds + checks) or scorer (`hello.mjs score <text>`). |

---

## Troubleshooting

### `ERROR: phase 'phase-a' cannot advance: no auditor_verdict event yet`

You skipped step 5. `advance.mjs` requires a pass `auditor_verdict` for
the from-phase before it will append a `phase_transition`. In a real
project the auditor specialist produces this; in this walkthrough we
synthesize it via `persistVerdict`.

### `ERROR: phase 'phase-a' cannot advance: auditor verdict is "block"`

Step 5 produced a block verdict. Re-run step 5 with `verdict: "pass"`.
`advance.mjs` uses the latest verdict — a re-audit supersedes the earlier
one without needing to clear state.

### `validateVerdict: pass verdicts require non-empty cross_ref_id`

You hand-crafted the verdict instead of calling `mintCrossRef`. The
shape is `[a-z0-9]+-[a-z0-9]{6}` (timestamp plus 6-char random). Use the
one-liner above verbatim — it mints a valid id via `mintCrossRef`.

### `ERROR: verifier resolves outside workspace`

Ralph's workspace boundary check fired. Either use an absolute path to a
verifier inside the workspace, or `cd "$WS"` first and use a relative path.

### `gate 'setup' BLOCKED`

Step 1's init + copy didn't complete. Redo step 1 in a fresh `$WS`.

### Ralph exhausted after 3 iterations

The verifier self-seeds an artifact in `$WS/artifacts/`. Exhaustion means
the directory isn't writable — check filesystem permissions on `$WS`.

---

## Using hello-phases as a template

Copy `examples/hello-phases/` to a new location, then:

1. Edit `PLAN.md` — rename the three phases, rewrite the deliverables tables.
2. Replace `gates/*.sh` with the real checks you want for each phase.
3. Write real verifiers under `verifiers/<category>/`.
4. Wire auditor dispatches so step 5 becomes automatic — see
   `skills/auditor/SKILL.md`. The orchestrator calls `persistVerdict` on
   the auditor's behalf once the blind review completes.
