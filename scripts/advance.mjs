#!/usr/bin/env node
import { resolve } from "node:path";
import { appendEvent, readEvents } from "./lib/state-log.mjs";
import { resolvePaths } from "./lib/paths.mjs";
import { validateVerdict as crossRefValidateVerdict, VerdictValidationError } from "./lib/cross-ref.mjs";

const OWNER = "advancer";

const EXIT_OK = 0;
const EXIT_USAGE = 2;
const EXIT_BLOCK = 1;

// Advancement contract (skills/auditor/SKILL.md §3 + scripts/lib/cross-ref.mjs
// header):
//   - An auditor_verdict event persists with `extra.status` = "pass" | "block"
//     (see persistVerdict at scripts/lib/cross-ref.mjs:413 — the verdict's
//     top-level `verdict` field is renamed to `status` at persist time).
//   - Pass verdicts must carry non-empty cross_ref_id AND codex_dispatch_id,
//     plus cross_ref_id must match FLOWFORGE_ID_RE shape.
//
// advance.mjs reads the persisted event (not the original verdict input),
// so we reconstruct the validator input shape before delegating to
// cross-ref's validateVerdict. Delegation keeps the pass-verdict-shape rules
// in ONE place — advance.mjs contributes the read/append plumbing only.

function usage() {
  return `Usage: advance.mjs <from-phase> <to-phase> [--workspace DIR]

Advances a flowforge project from <from-phase> to <to-phase>. Refuses unless
the most recent auditor_verdict event for <from-phase> has verdict="pass" and
carries both cross_ref_id and codex_dispatch_id (cross-vendor provenance).

Emits a phase_transition event with { from_phase, to_phase, verdict_ref }
where verdict_ref is the verdict event's timestamp (the only stable handle
state-log.mjs gives us — entries have no internal id field).

Exit codes:
  0  advancement succeeded
  1  cannot advance — no verdict, wrong status, or missing provenance
  2  usage error`;
}

function parseArgs(argv) {
  const out = { fromPhase: null, toPhase: null, workspaceRoot: process.cwd(), help: false };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--workspace") out.workspaceRoot = argv[++i];
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a.startsWith("--")) {
      const err = new Error(`unknown flag: ${a}`);
      err.code = "EADV_USAGE";
      throw err;
    } else positional.push(a);
  }
  // Don't validate positional count when --help was requested — help is a
  // pure-print short-circuit in the CLI entry below.
  if (!out.help) {
    if (positional.length !== 2) {
      const err = new Error(
        `expected exactly two phase names, got ${positional.length}: ${positional.join(", ") || "(none)"}`,
      );
      err.code = "EADV_USAGE";
      throw err;
    }
    out.fromPhase = positional[0];
    out.toPhase = positional[1];
  }
  return out;
}

// Reconstruct the validator's expected input shape from a persisted
// auditor_verdict event. The persister (cross-ref.mjs:persistVerdict)
// renames `verdict` → `status` in extra; we invert that here.
function verdictFromEvent(event) {
  const ex = event?.extra ?? {};
  return {
    verdict: ex.status,
    phase: event?.phase,
    gate_name: ex.gate_name,
    gate_exit_code: ex.gate_exit_code ?? null,
    codex_blocker_count: ex.codex_blocker_count ?? null,
    codex_high_count: ex.codex_high_count ?? null,
    codex_dispatch_id: ex.codex_dispatch_id ?? null,
    cross_ref_id: ex.cross_ref_id ?? null,
    codex_artifact_path: ex.codex_artifact_path ?? null,
    deliverables_covered: ex.deliverables_covered ?? null,
    deliverables_missing: ex.deliverables_missing ?? null,
    remediation: ex.remediation ?? null,
    // advance.mjs reconstructs the validator input from persisted state.
    // `deferred` was added with Phase D carry-forward to let pass verdicts
    // advance with documented HIGH deferrals; must round-trip through the
    // ledger, not be dropped here. `null` remains the v0 default and is
    // still valid for pass verdicts with codex_high_count=0.
    deferred: ex.deferred ?? null,
  };
}

// Most recent auditor_verdict event for the named phase. Tail-first scan so
// the latest re-audit wins (matches cross-ref's "latest-attach-wins" pattern).
function findLatestVerdict(events, fromPhase) {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.event_type === "auditor_verdict" && e?.phase === fromPhase) return e;
  }
  return null;
}

// The interview gate applies only to the FIRST phase_transition in a project.
// Rationale: the interview is a bootstrap act — once the project has
// transitioned once, the PLAN.md it produced is load-bearing and subsequent
// transitions rely only on auditor_verdict. Gating every transition on
// interview_complete would be noise and would break existing projects that
// predate this gate.
//
// Pass when: no phase_transition exists yet (first transition) AND either
// interview_complete or interview_skipped is on the log. Block otherwise.
// Pass trivially when: at least one phase_transition already exists (not
// first, the gate doesn't apply).
//
// interview_abandoned is NOT a pass — abandonment is an explicit declaration
// that the project isn't a flowforge fit; advance should stay blocked.
function checkInterviewGate(events) {
  const hasPriorTransition = events.some((e) => e?.event_type === "phase_transition");
  if (hasPriorTransition) return { pass: true };

  let complete = false;
  let skipped = false;
  let abandoned = null;
  for (const e of events) {
    if (e?.event_type === "interview_complete") complete = true;
    else if (e?.event_type === "interview_skipped") skipped = true;
    else if (e?.event_type === "interview_abandoned") {
      abandoned = e?.extra?.reason ?? "unspecified";
    }
  }
  if (complete || skipped) return { pass: true };
  if (abandoned) {
    return {
      pass: false,
      remediation:
        `interview_abandoned event on the log (reason: ${abandoned}). ` +
        `Abandonment means the project is not a flowforge fit — advance stays blocked. ` +
        `Use a different tool, or start a new workspace and re-run /flowforge:interview.`,
    };
  }
  return {
    pass: false,
    remediation:
      `no interview on the log. Run /flowforge:interview <workspace> to bootstrap a ` +
      `machine-verifiable PLAN.md, or bypass via ` +
      `'node scripts/interview.mjs skip --workspace <dir> --reason hand-authored' ` +
      `if you authored PLAN.md by hand.`,
  };
}

export async function runAdvance({
  fromPhase,
  toPhase,
  workspaceRoot,
  stdoutWrite,
  stderrWrite,
} = {}) {
  const out = stdoutWrite ?? ((s) => process.stdout.write(s));
  const err = stderrWrite ?? ((s) => process.stderr.write(s));

  if (!fromPhase || !toPhase) {
    err(`ERROR: both <from-phase> and <to-phase> are required\n\n${usage()}\n`);
    return EXIT_USAGE;
  }
  if (fromPhase === toPhase) {
    err(`ERROR: from-phase and to-phase must differ (got '${fromPhase}' twice)\n`);
    return EXIT_USAGE;
  }

  const absWorkspace = resolve(workspaceRoot ?? process.cwd());
  const paths = resolvePaths(absWorkspace);

  // Non-locking read-then-append. A concurrent process that appends a new
  // auditor_verdict between this readEvents call and the appendEvent below
  // could cause advance to transition on a stale verdict. This is acceptable
  // by contract: advance is called sequentially by the orchestrator (one
  // phase transition at a time), and the orchestrator serializes its own
  // dispatches. Concurrent advance invocations on the same phase are a
  // protocol violation, not an advance-level bug to guard against with
  // filesystem locks. If that contract ever weakens, add a
  // `ralph.*.lock`-style per-phase lockfile here.
  const events = readEvents(paths.stateFile);

  // Interview gate: the first phase_transition requires interview_complete
  // or interview_skipped. See checkInterviewGate() header for rationale.
  const interviewGate = checkInterviewGate(events);
  if (!interviewGate.pass) {
    err(
      `ERROR: phase '${fromPhase}' cannot advance: interview gate blocks first transition.\n` +
        `REMEDIATION: ${interviewGate.remediation}\n`,
    );
    return EXIT_BLOCK;
  }

  const verdictEvent = findLatestVerdict(events, fromPhase);

  if (!verdictEvent) {
    err(
      `ERROR: phase '${fromPhase}' cannot advance: no auditor_verdict event yet. ` +
        `Dispatch the auditor specialist at end-of-phase before advancing.\n`,
    );
    return EXIT_BLOCK;
  }

  const reconstructed = verdictFromEvent(verdictEvent);

  if (reconstructed.verdict !== "pass") {
    err(
      `ERROR: phase '${fromPhase}' cannot advance: auditor verdict is ` +
        `${JSON.stringify(reconstructed.verdict ?? null)} (expected 'pass').\n`,
    );
    if (reconstructed.remediation) {
      err(`REMEDIATION: ${reconstructed.remediation}\n`);
    }
    return EXIT_BLOCK;
  }

  try {
    crossRefValidateVerdict(reconstructed);
  } catch (vErr) {
    const isVerdictError = vErr instanceof VerdictValidationError ||
      vErr?.name === "VerdictValidationError";
    err(
      `ERROR: phase '${fromPhase}' cannot advance: ${vErr.message}\n` +
        (isVerdictError
          ? `The auditor verdict is malformed — cross-vendor provenance pairing is required.\n`
          : `Unexpected validator error (${vErr?.code ?? "unknown"}).\n`),
    );
    return EXIT_BLOCK;
  }

  const verdictRef = verdictEvent.timestamp ?? null;

  appendEvent(paths.stateFile, {
    phase: toPhase,
    event_type: "phase_transition",
    owner: OWNER,
    extra: {
      from_phase: fromPhase,
      to_phase: toPhase,
      verdict_ref: verdictRef,
      cross_ref_id: reconstructed.cross_ref_id,
      codex_dispatch_id: reconstructed.codex_dispatch_id,
    },
  });

  out(
    `advanced ${fromPhase} -> ${toPhase} ` +
      `(verdict_ref=${verdictRef ?? "null"}, cross_ref=${reconstructed.cross_ref_id})\n`,
  );
  return EXIT_OK;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`ERROR: ${e.message}\n\n${usage()}\n`);
    process.exit(EXIT_USAGE);
  }
  if (args.help) {
    process.stdout.write(usage() + "\n");
    process.exit(EXIT_OK);
  }
  const code = await runAdvance({
    fromPhase: args.fromPhase,
    toPhase: args.toPhase,
    workspaceRoot: args.workspaceRoot,
  });
  process.exit(code);
}
