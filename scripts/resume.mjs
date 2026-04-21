#!/usr/bin/env node
// flowforge resume — what do I do next?
//
// Reads the STATE.jsonl tail and reports:
//   - Current phase (the most recent phase_start not yet phase_complete'd; or
//     the last phase_complete's phase if everything is idle).
//   - The most recent gate_pass (if any) — last completed gate.
//   - Stale Ralph loops: ralph_start without matching ralph_complete|
//     ralph_exhausted|ralph_cancelled|ralph_error, producing a concrete
//     `rm <lockfile>` hint and the recommendation to re-invoke.
//   - Unresolved escalations (same fingerprint diagnose uses).
//   - The "next action" — a single-line recommendation driven by the state
//     model: mid-Ralph-crash → cleanup; gate blocked → fix + retry;
//     gate passed → advance; idle → kick off next phase.
//
// Idempotent: reading state never writes events. Running this twice in a
// row yields identical output (modulo generated_at in --json mode).
//
// Invariants this reader relies on, listed so future maintainers don't
// accidentally break them:
//   1. ralph events for one run share an `extra.run_id` minted by ralph.mjs.
//      A ralph_start without a terminal event (ralph_complete/ralph_exhausted/
//      ralph_cancelled/ralph_error) for the SAME run_id means that loop
//      crashed or was SIGKILLed.
//   2. Gate events now also carry `extra.run_id` (Phase D additive change).
//      A gate_start without a gate_pass|gate_block|gate_error terminal means
//      the gate-runner itself crashed — rare, but we surface it.
//   3. phase_transition signals advancement; advance.mjs is the only writer.

import { join, resolve } from "node:path";
import { resolvePaths } from "./lib/paths.mjs";
import { readEvents } from "./lib/state-log.mjs";

export const RESUME_SCHEMA_VERSION = 1;

const EXIT_OK = 0;
const EXIT_STALE = 1;
const EXIT_USAGE = 2;

// Terminal states for ralph/gate runs. Anything whose run_id appears as a
// *_start but NOT in one of these is considered stale.
const RALPH_TERMINAL = new Set(["ralph_complete", "ralph_exhausted", "ralph_cancelled", "ralph_error"]);
const GATE_TERMINAL = new Set(["gate_pass", "gate_block", "gate_error"]);

// Shell-safe single-quote: wrap in single quotes; any embedded single quote
// becomes the classic '\'' escape. Used for paths/gate-names rendered into
// copy-paste command hints so a path with spaces or a crafted string with
// shell metacharacters can't cause the user to execute something different
// from what the hint describes. No shell injection surface here because
// resume never EXECUTES these strings — but the UX bug (broken paste) is real.
function shQuote(s) {
  if (s == null) return "''";
  const str = String(s);
  return "'" + str.replace(/'/g, "'\\''") + "'";
}

// ---------------------------------------------------------------------------
// Analyzers (pure functions over events[]).
// ---------------------------------------------------------------------------

// Phase state reconstruction over the events actually written by flowforge today:
//   - `phase_transition` (from advance.mjs) — authoritative completion of
//     from_phase. We treat its timestamp as the "completion time" of
//     from_phase AND the "start time" of to_phase.
//   - `specialist_dispatch` (from dispatch.mjs) — work is being routed to a
//     phase; treated as a phase-start signal for that phase.
//   - `phase_start` / `phase_complete` — reserved for future explicit
//     lifecycle writers. Recognized for back-compat with hand-authored
//     test fixtures and external producers.
//
// "Current phase" resolution (tail-first):
//   1. Find the latest phase-start signal (phase_start OR specialist_dispatch
//      OR phase_transition.to_phase).
//   2. If the latest phase-complete signal (phase_complete OR
//      phase_transition.from_phase) is newer than the start, phase is idle.
//   3. If no signals at all, state is no_phase_started.
//
// Timestamps are ISO strings — Date.parse gives NaN for malformed values;
// those events are ignored rather than throwing.
const START_EVENT_TYPES = new Set(["phase_start", "specialist_dispatch", "phase_transition"]);

function startPhaseOf(event) {
  if (!event) return null;
  if (event.event_type === "phase_start") return event.phase;
  if (event.event_type === "specialist_dispatch") return event.phase;
  if (event.event_type === "phase_transition") return event.extra?.to_phase ?? event.phase;
  return null;
}

function completePhaseOf(event) {
  if (!event) return null;
  if (event.event_type === "phase_complete") return event.phase;
  if (event.event_type === "phase_transition") return event.extra?.from_phase ?? null;
  return null;
}

export function findCurrentPhase(events) {
  let latestStart = null;
  let latestComplete = null;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (!latestStart && START_EVENT_TYPES.has(e?.event_type)) {
      const phase = startPhaseOf(e);
      if (phase) latestStart = { event: e, phase, ts: Date.parse(e.timestamp ?? "") };
    }
    if (!latestComplete && (e?.event_type === "phase_complete" || e?.event_type === "phase_transition")) {
      const phase = completePhaseOf(e);
      if (phase) latestComplete = { event: e, phase, ts: Date.parse(e.timestamp ?? "") };
    }
    if (latestStart && latestComplete) break;
  }
  if (!latestStart && !latestComplete) {
    return { phase: null, state: "no_phase_started", last_phase_complete: null };
  }
  if (!latestStart && latestComplete) {
    return { phase: latestComplete.phase, state: "completed_without_start", last_phase_complete: latestComplete.phase };
  }
  // If the same phase_transition event supplies both the latest complete
  // (from_phase) and the latest start (to_phase), the transition is the
  // atomic "A done → B active" moment; B wins regardless of timestamp tie.
  const sameTransition =
    latestComplete &&
    latestStart &&
    latestComplete.event === latestStart.event &&
    latestStart.event?.event_type === "phase_transition";
  if (sameTransition) {
    return { phase: latestStart.phase, state: "in_progress", last_phase_complete: latestComplete.phase };
  }
  if (latestComplete && Number.isFinite(latestComplete.ts) && Number.isFinite(latestStart.ts) && latestComplete.ts >= latestStart.ts) {
    return { phase: latestComplete.phase, state: "idle", last_phase_complete: latestComplete.phase };
  }
  return { phase: latestStart.phase, state: "in_progress", last_phase_complete: latestComplete?.phase ?? null };
}

export function findLastGatePass(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.event_type === "gate_pass") {
      return {
        phase: e.phase,
        gate_name: e.extra?.gate_name ?? null,
        run_id: e.extra?.run_id ?? null,
        timestamp: e.timestamp,
      };
    }
  }
  return null;
}

export function findLastGateBlock(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.event_type === "gate_block") {
      return {
        phase: e.phase,
        gate_name: e.extra?.gate_name ?? null,
        run_id: e.extra?.run_id ?? null,
        remediation: e.extra?.remediation ?? null,
        exit_code: e.extra?.exit_code ?? null,
        stderr_preview: e.extra?.stderr_preview ?? null,
        timestamp: e.timestamp,
      };
    }
  }
  return null;
}

// Detect ralph_start events with no matching terminal event for the same run_id.
// A ralph_start with a missing run_id is ALSO reported — it implies a writer
// bug, but the invocation is just as orphaned as a matched-but-unterminated one.
export function findStaleRalphRuns(events, { stateDir } = {}) {
  const starts = new Map(); // run_id -> start event
  const startsMissingId = [];
  const terminated = new Set();
  for (const e of events) {
    if (e?.event_type === "ralph_start") {
      const runId = e?.extra?.run_id;
      if (runId) starts.set(runId, e);
      else startsMissingId.push(e);
      continue;
    }
    if (RALPH_TERMINAL.has(e?.event_type)) {
      const rid = e.extra?.run_id;
      if (rid) terminated.add(rid);
    }
  }
  const stale = [];
  const buildLockfile = (phase) => {
    // Mirror scripts/ralph.mjs — phase is coerced to "_default" when null/empty,
    // then non-alphanumeric (and not [._-]) chars are replaced with "_".
    const phaseSlug = (phase ?? "_default").replace(/[^a-zA-Z0-9._-]/g, "_");
    return stateDir ? join(stateDir, `ralph.${phaseSlug}.lock`) : null;
  };
  for (const [runId, startEv] of starts) {
    if (terminated.has(runId)) continue;
    stale.push({
      run_id: runId,
      phase: startEv.phase,
      started_at: startEv.timestamp,
      verifier: typeof startEv.extra?.verifier === "string" ? startEv.extra.verifier : null,
      max_iter: typeof startEv.extra?.max_iter === "number" ? startEv.extra.max_iter : null,
      lockfile_hint: buildLockfile(startEv.phase),
      missing_run_id: false,
    });
  }
  for (const startEv of startsMissingId) {
    stale.push({
      run_id: null,
      phase: startEv.phase,
      started_at: startEv.timestamp,
      verifier: typeof startEv.extra?.verifier === "string" ? startEv.extra.verifier : null,
      max_iter: typeof startEv.extra?.max_iter === "number" ? startEv.extra.max_iter : null,
      lockfile_hint: buildLockfile(startEv.phase),
      missing_run_id: true,
    });
  }
  return stale;
}

// Detect gate_start events without a terminal — gate-runner crashed (rare).
export function findStaleGateRuns(events) {
  const starts = new Map();
  const startsMissingId = [];
  const terminated = new Set();
  for (const e of events) {
    if (e?.event_type === "gate_start") {
      const runId = e.extra?.run_id;
      if (runId) starts.set(runId, e);
      else startsMissingId.push(e);
      continue;
    }
    if (GATE_TERMINAL.has(e?.event_type)) {
      const rid = e.extra?.run_id;
      if (rid) terminated.add(rid);
    }
  }
  const stale = [];
  for (const [runId, startEv] of starts) {
    if (terminated.has(runId)) continue;
    stale.push({
      run_id: runId,
      phase: startEv.phase,
      gate_name: typeof startEv.extra?.gate_name === "string" ? startEv.extra.gate_name : null,
      started_at: startEv.timestamp,
      script_path: typeof startEv.extra?.script_path === "string" ? startEv.extra.script_path : null,
      missing_run_id: false,
    });
  }
  for (const startEv of startsMissingId) {
    stale.push({
      run_id: null,
      phase: startEv.phase,
      gate_name: typeof startEv.extra?.gate_name === "string" ? startEv.extra.gate_name : null,
      started_at: startEv.timestamp,
      script_path: typeof startEv.extra?.script_path === "string" ? startEv.extra.script_path : null,
      missing_run_id: true,
    });
  }
  return stale;
}

export function findUnresolvedEscalations(events) {
  const resolved = new Set();
  for (const e of events) {
    if (e?.event_type === "escalate_resolved" && e.extra?.escalation_id) resolved.add(e.extra.escalation_id);
  }
  const open = [];
  for (const e of events) {
    if (e?.event_type !== "escalate") continue;
    const id = e.extra?.escalation_id;
    if (!id || resolved.has(id)) continue;
    open.push({ escalation_id: id, phase: e.phase, to: e.extra?.to ?? null, reason: e.extra?.reason ?? null });
  }
  return open;
}

// ---------------------------------------------------------------------------
// Next-action selector.
// ---------------------------------------------------------------------------

// Priority ladder. Highest priority first — whichever fires first wins.
// Kept flat (no nested conditionals) for auditability and so adding a new
// recovery state is a one-line append.
export function selectNextAction(analysis) {
  const {
    currentPhase,
    lastGatePass,
    lastGateBlock,
    staleRalphRuns,
    staleGateRuns,
    unresolvedEscalations,
  } = analysis;

  if (unresolvedEscalations.length > 0) {
    const ids = unresolvedEscalations.map((e) => e.escalation_id).join(", ");
    return {
      kind: "resolve_escalation",
      message:
        `${unresolvedEscalations.length} unresolved escalation(s) must be closed before advancing: ${ids}. ` +
        "Resolve via cowork's ledger (node scripts/codex-companion.mjs ledger resolve ...).",
    };
  }

  if (staleRalphRuns.length > 0) {
    const run = staleRalphRuns[0]; // oldest first — they were returned in insertion order
    const runIdStr = run.run_id ?? "(missing)";
    const idNote = run.missing_run_id ? " (writer bug: ralph_start had no run_id)" : "";
    const verifier = run.verifier ?? "<verifier>";
    const phase = run.phase ?? "<phase>";
    const maxIter = run.max_iter ?? 50;
    const cmd = `node scripts/ralph.mjs ${shQuote(verifier)} --phase ${shQuote(phase)} --max-iter ${maxIter}`;
    return {
      kind: "recover_ralph",
      message:
        `Stale Ralph loop detected: run_id=${runIdStr}${idNote} in phase '${phase}' never reached a terminal event. ` +
        (run.lockfile_hint
          ? `If the process is genuinely dead, remove the lockfile and re-invoke:\n  rm ${shQuote(run.lockfile_hint)}\n  ${cmd}`
          : `Re-invoke with: ${cmd}`),
      stale: staleRalphRuns,
    };
  }

  if (staleGateRuns.length > 0) {
    const run = staleGateRuns[0];
    const runIdStr = run.run_id ?? "(missing)";
    const idNote = run.missing_run_id ? " (writer bug: gate_start had no run_id)" : "";
    const gateName = run.gate_name ?? "<gate>";
    const phase = run.phase ?? "<phase>";
    return {
      kind: "recover_gate",
      message:
        `Stale gate invocation: run_id=${runIdStr}${idNote} in phase '${phase}' for gate '${gateName}' ` +
        "never reached gate_pass/gate_block/gate_error — the gate-runner likely crashed. Re-invoke:\n" +
        `  node scripts/gate.mjs ${shQuote(gateName)} --phase ${shQuote(phase)}`,
      stale: staleGateRuns,
    };
  }

  if (lastGateBlock && (!lastGatePass || Date.parse(lastGateBlock.timestamp) > Date.parse(lastGatePass.timestamp))) {
    const gateName = lastGateBlock.gate_name ?? "<gate>";
    const phase = lastGateBlock.phase ?? "<phase>";
    return {
      kind: "fix_and_retry_gate",
      message:
        `Last gate action was a BLOCK on '${gateName}' (phase ${phase}, exit ${lastGateBlock.exit_code}). ` +
        (lastGateBlock.remediation
          ? `Remediation hint from the gate script: ${String(lastGateBlock.remediation).replace(/[\r\n]+/g, " ")}`
          : "Inspect the stderr preview in STATE.jsonl and fix the underlying failure before retrying.") +
        `\nRe-run:\n  node scripts/gate.mjs ${shQuote(gateName)} --phase ${shQuote(phase)}`,
    };
  }

  if (currentPhase.state === "in_progress") {
    return {
      kind: "continue_phase",
      message:
        `Phase '${currentPhase.phase}' is in progress` +
        (lastGatePass ? ` — last gate pass was '${lastGatePass.gate_name}'.` : " — no gate has passed yet for this phase.") +
        " Continue with the next deliverable for this phase, or run the phase's gate when ready.",
    };
  }

  if (currentPhase.state === "idle" || currentPhase.state === "completed_without_start") {
    const phase = currentPhase.phase ?? "<phase>";
    const note =
      currentPhase.state === "completed_without_start"
        ? " (malformed event stream — phase_complete with no matching phase_start in window)"
        : "";
    return {
      kind: "advance_phase",
      message:
        `Phase '${phase}' is complete${note}. Advance with:\n  node scripts/advance.mjs ${shQuote(phase)} <next-phase>\n` +
        "(or kick off the next phase via /flowforge:dispatch).",
    };
  }

  return {
    kind: "bootstrap",
    message: "No phase has started yet. Author PLAN.md with at least one phase, then dispatch a specialist to begin.",
  };
}

// ---------------------------------------------------------------------------
// Top-level.
// ---------------------------------------------------------------------------

export function runResume({ events, stateDir }) {
  const currentPhase = findCurrentPhase(events);
  const lastGatePass = findLastGatePass(events);
  const lastGateBlock = findLastGateBlock(events);
  const staleRalphRuns = findStaleRalphRuns(events, { stateDir });
  const staleGateRuns = findStaleGateRuns(events);
  const unresolvedEscalations = findUnresolvedEscalations(events);

  const analysis = {
    currentPhase,
    lastGatePass,
    lastGateBlock,
    staleRalphRuns,
    staleGateRuns,
    unresolvedEscalations,
  };
  const nextAction = selectNextAction(analysis);
  return { analysis, nextAction };
}

export function runResumeFromFile({ workspaceRoot }) {
  const paths = resolvePaths(workspaceRoot);
  let events = [];
  try {
    events = readEvents(paths.stateFile);
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  return {
    ...runResume({ events, stateDir: paths.stateDir }),
    state_file: paths.stateFile,
    events_read: events.length,
  };
}

export function renderResume(result) {
  const { analysis, nextAction, state_file, events_read } = result;
  const lines = [];
  lines.push(`Resume — read ${events_read} event(s) from ${state_file}.`);
  lines.push("");
  lines.push(`Current phase: ${analysis.currentPhase.phase ?? "(none)"} (${analysis.currentPhase.state})`);
  lines.push(
    `Last gate pass: ${analysis.lastGatePass ? `${analysis.lastGatePass.phase}/${analysis.lastGatePass.gate_name} at ${analysis.lastGatePass.timestamp}` : "(none yet)"}`,
  );
  if (analysis.lastGateBlock) {
    lines.push(
      `Last gate block: ${analysis.lastGateBlock.phase}/${analysis.lastGateBlock.gate_name} at ${analysis.lastGateBlock.timestamp}`,
    );
  }
  if (analysis.staleRalphRuns.length > 0) {
    lines.push(`Stale Ralph runs: ${analysis.staleRalphRuns.length}`);
    for (const r of analysis.staleRalphRuns) {
      lines.push(`  - run_id=${r.run_id} phase=${r.phase} started=${r.started_at} lockfile=${r.lockfile_hint ?? "(unknown)"}`);
    }
  }
  if (analysis.staleGateRuns.length > 0) {
    lines.push(`Stale gate runs: ${analysis.staleGateRuns.length}`);
    for (const r of analysis.staleGateRuns) {
      lines.push(`  - run_id=${r.run_id} phase=${r.phase} gate=${r.gate_name ?? "(unknown)"} started=${r.started_at}`);
    }
  }
  if (analysis.unresolvedEscalations.length > 0) {
    lines.push(`Unresolved escalations: ${analysis.unresolvedEscalations.length}`);
    for (const e of analysis.unresolvedEscalations) {
      lines.push(`  - ${e.escalation_id} phase=${e.phase} to=${e.to ?? "(any)"} reason=${e.reason ?? "(none)"}`);
    }
  }
  lines.push("");
  lines.push("Next recommended action:");
  lines.push(`  [${nextAction.kind}]`);
  for (const line of nextAction.message.split("\n")) lines.push(`  ${line}`);
  return lines.join("\n") + "\n";
}

export function renderResumeJson(result) {
  return {
    schema_version: RESUME_SCHEMA_VERSION,
    generated_at: new Date().toISOString(),
    state_file: result.state_file,
    events_read: result.events_read,
    current_phase: result.analysis.currentPhase,
    last_gate_pass: result.analysis.lastGatePass,
    last_gate_block: result.analysis.lastGateBlock,
    stale_ralph_runs: result.analysis.staleRalphRuns,
    stale_gate_runs: result.analysis.staleGateRuns,
    unresolved_escalations: result.analysis.unresolvedEscalations,
    next_action: result.nextAction,
  };
}

// ---------------------------------------------------------------------------
// CLI.
// ---------------------------------------------------------------------------

function usage() {
  return `Usage: resume.mjs [--json] [--workspace DIR]

Reads <workspaceRoot>/.flowforge/STATE.jsonl and reports current phase,
last completed gate, stale Ralph/gate runs, and the next recommended action.
Idempotent — reading never writes events.

Exit codes:
  0  nothing stale; next action is a forward-progress step
  1  stale Ralph/gate run detected OR unresolved escalations pending
  2  usage error`;
}

function parseArgs(argv) {
  const out = { json: false, workspaceRoot: process.cwd(), help: false };
  const requireValue = (flag, i) => {
    if (i >= argv.length) {
      const err = new Error(`${flag} requires a value`);
      err.code = "ERESUME_USAGE";
      throw err;
    }
    return argv[i];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") out.json = true;
    else if (a === "--workspace") out.workspaceRoot = requireValue("--workspace", ++i);
    else if (a === "--help" || a === "-h") out.help = true;
    else {
      const err = new Error(`unknown argument: ${a}`);
      err.code = "ERESUME_USAGE";
      throw err;
    }
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`ERROR: ${err.message}\n${usage()}\n`);
    process.exit(EXIT_USAGE);
  }
  if (args.help) {
    process.stdout.write(usage() + "\n");
    process.exit(EXIT_OK);
  }
  const result = runResumeFromFile({ workspaceRoot: resolve(args.workspaceRoot) });
  if (args.json) {
    process.stdout.write(JSON.stringify(renderResumeJson(result), null, 2) + "\n");
  } else {
    process.stdout.write(renderResume(result));
  }
  const hasStale =
    result.analysis.staleRalphRuns.length > 0 ||
    result.analysis.staleGateRuns.length > 0 ||
    result.analysis.unresolvedEscalations.length > 0;
  process.exit(hasStale ? EXIT_STALE : EXIT_OK);
}
