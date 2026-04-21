#!/usr/bin/env node
// flowforge diagnose — heuristic-driven triage over the recent STATE.jsonl tail.
//
// Contract:
//   - runDiagnoseHeuristics(events, opts) is PURE. It accepts a pre-read slice
//     of events (already tailed to --last N by the caller) and a config blob,
//     and returns an ordered array of findings. No I/O inside heuristics; tests
//     feed synthetic events and assert deterministically.
//   - I/O lives at the CLI boundary (readEvents from state-log.mjs) and in
//     runDiagnoseFromFile, which wraps the pure core for non-test callers.
//   - `now` is injectable so tests freeze time without monkey-patching Date.
//   - Each heuristic is exported individually so tests can exercise them in
//     isolation and so future maintainers can add/remove rules without
//     touching the dispatcher.
//
// Severity is ordinal (`high|medium|low|info`) to match SARIF/GitHub Code
// Scanning conventions. The JSON schema is an envelope — top-level object
// with schema_version, generated_at, window, and findings[] — so downstream
// consumers survive future field additions without a flat-array migration.
//
// Rules shipped in v1 (distilled from the Codex research call):
//   HIGH  phase_stuck                — phase_start > DEFAULT_PHASE_STUCK_HOURS old with no matching phase_complete
//   HIGH  gate_repeatedly_blocked    — same (phase, gate_name) blocked ≥3 consecutive times (no intervening pass)
//   HIGH  ralph_exhausted            — ralph_exhausted event within the inspected window
//   HIGH  unresolved_escalations     — escalate events with no matching escalate_resolved by escalation_id
//   MEDIUM gate_flapping             — same gate blocked ≥3 times across last 20 events with interleaved passes (chronic, not acute)
//   MEDIUM budget_exceeded           — cumulative codex token spend crosses opts.tokenBudget
//   LOW   schema_drift               — any event with schema_version > reader's SCHEMA_VERSION
//   INFO  healthy                    — emitted only when no other finding fires AND the window is non-empty

import { resolve } from "node:path";
import { resolvePaths } from "./lib/paths.mjs";
import { readEvents, SCHEMA_VERSION as READER_SCHEMA_VERSION } from "./lib/state-log.mjs";

export const DIAGNOSE_SCHEMA_VERSION = 1;

export const SEVERITY_RANK = { high: 0, medium: 1, low: 2, info: 3 };

export const DEFAULT_WINDOW_EVENTS = 50;
export const DEFAULT_PHASE_STUCK_HOURS = 24;
export const DEFAULT_GATE_BLOCK_CONSECUTIVE = 3;
export const DEFAULT_GATE_BLOCK_WINDOW = 20;
export const DEFAULT_GATE_BLOCK_COUNT_IN_WINDOW = 3;

const EXIT_OK = 0;
const EXIT_FINDINGS = 1;
const EXIT_USAGE = 2;

// ---------------------------------------------------------------------------
// Individual heuristics (pure functions).
// ---------------------------------------------------------------------------

// Latest-phase scan: if the most recent start-signal for any phase is older
// than opts.phaseStuckHours and no completion signal for that phase arrived
// after it, that phase is stuck.
//
// Phase start signals (in priority order, newest wins):
//   - phase_start (explicit future/test lifecycle writer)
//   - specialist_dispatch (dispatch.mjs routes phase work to a specialist)
//   - phase_transition (advance.mjs; extra.to_phase becomes the new current phase)
//
// Phase complete signals:
//   - phase_complete (explicit future/test lifecycle writer)
//   - phase_transition (extra.from_phase is the phase just completed)
export function detectPhaseStuck(events, opts = {}) {
  const hours = opts.phaseStuckHours ?? DEFAULT_PHASE_STUCK_HOURS;
  const now = opts.now ?? Date.now();
  const cutoffMs = now - hours * 3600 * 1000;

  // Map phase -> { lastStartTs, lastCompleteTs }. Start/complete can come
  // from distinct event types for the same phase (e.g. specialist_dispatch
  // starts phase A; phase_transition from=A, to=B completes it).
  const perPhase = new Map();
  const update = (phase, key, ts) => {
    if (!phase) return;
    const cell = perPhase.get(phase) ?? { lastStartTs: null, lastCompleteTs: null };
    if (!cell[key] || ts > cell[key]) cell[key] = ts;
    perPhase.set(phase, cell);
  };
  for (const e of events) {
    const ts = Date.parse(e?.timestamp ?? "");
    if (!Number.isFinite(ts)) continue;
    if (e.event_type === "phase_start" || e.event_type === "specialist_dispatch") {
      update(e.phase, "lastStartTs", ts);
    } else if (e.event_type === "phase_transition") {
      update(e.extra?.from_phase ?? null, "lastCompleteTs", ts);
      update(e.extra?.to_phase ?? null, "lastStartTs", ts);
    } else if (e.event_type === "phase_complete") {
      update(e.phase, "lastCompleteTs", ts);
    }
  }

  const stuck = [];
  for (const [phase, { lastStartTs, lastCompleteTs }] of perPhase) {
    if (lastStartTs == null) continue;
    if (lastStartTs > cutoffMs) continue; // still inside SLA window
    if (lastCompleteTs != null && lastCompleteTs > lastStartTs) continue;
    stuck.push({
      phase,
      startedAt: new Date(lastStartTs).toISOString(),
      ageHours: Math.round((now - lastStartTs) / 3600 / 1000),
    });
  }

  if (stuck.length === 0) return null;

  // Stable order: oldest-first, then phase-alpha for tie-breaks.
  stuck.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.phase.localeCompare(b.phase));

  const names = stuck.map((s) => `${s.phase} (${s.ageHours}h)`).join(", ");
  return {
    id: "phase_stuck",
    severity: "high",
    message: `${stuck.length} phase(s) started >${hours}h ago without completing: ${names}.`,
    remediation:
      "Run /flowforge:resume to see the last completed gate and next recommended action. " +
      "If the phase genuinely needs more time, emit a phase_complete or escalate for human review.",
    details: { phases: stuck, sla_hours: hours },
  };
}

// "Acutely stuck" — same gate_name blocked N consecutive times (within the
// per-gate subsequence). We walk the window tail→head and count consecutive
// gate_block entries for each (phase, gate_name) until a gate_pass for the
// same (phase, gate_name) breaks the streak.
export function detectGateRepeatedlyBlocked(events, opts = {}) {
  const threshold = opts.gateBlockConsecutive ?? DEFAULT_GATE_BLOCK_CONSECUTIVE;
  const perKey = new Map(); // key -> { consecutive: int, lastBlockEvent, broken: bool }

  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.event_type !== "gate_block" && e?.event_type !== "gate_pass") continue;
    const name = e.extra?.gate_name;
    if (!name) continue;
    const key = `${e.phase}::${name}`;
    const cell = perKey.get(key) ?? { consecutive: 0, lastBlockEvent: null, broken: false };
    if (cell.broken) continue;
    if (e.event_type === "gate_block") {
      cell.consecutive += 1;
      if (!cell.lastBlockEvent) cell.lastBlockEvent = e;
    } else {
      cell.broken = true; // pass seen later than any blocks we already counted
    }
    perKey.set(key, cell);
  }

  const offenders = [];
  for (const [key, cell] of perKey) {
    if (cell.consecutive < threshold) continue;
    const [phase, gate_name] = key.split("::");
    // Defensive: stderr_preview / remediation are caller-supplied. A malformed
    // writer could persist a number or object. Coerce to string (or null) so a
    // bad upstream payload can't crash diagnose.
    const rawPreview = cell.lastBlockEvent?.extra?.stderr_preview;
    const preview = typeof rawPreview === "string" ? rawPreview.slice(-512) : null;
    const rawRem = cell.lastBlockEvent?.extra?.remediation;
    const remediation = typeof rawRem === "string" ? rawRem : null;
    offenders.push({
      phase,
      gate_name,
      consecutive_blocks: cell.consecutive,
      last_stderr_preview: preview,
      remediation_hint: remediation,
    });
  }

  if (offenders.length === 0) return null;
  offenders.sort((a, b) => b.consecutive_blocks - a.consecutive_blocks || a.gate_name.localeCompare(b.gate_name));

  const summary = offenders
    .map((o) => `${o.phase}/${o.gate_name} (×${o.consecutive_blocks})`)
    .join(", ");
  return {
    id: "gate_repeatedly_blocked",
    severity: "high",
    message: `Gate(s) blocked ≥${threshold} consecutive times without a pass: ${summary}.`,
    remediation:
      "Inspect the last stderr preview and remediation hint for each gate; fix the underlying verifier failure " +
      "rather than re-running. If the gate is wrong (not the code), update the gate script or escalate.",
    details: { offenders, threshold },
  };
}

// "Chronic" flapping — same gate blocked ≥N times within last M events even
// if intervening passes broke the streak. Helpful signal when a gate is
// shaky/flaky rather than acutely stuck.
export function detectGateFlapping(events, opts = {}) {
  const windowSize = opts.gateBlockWindow ?? DEFAULT_GATE_BLOCK_WINDOW;
  const countThreshold = opts.gateBlockWindowCount ?? DEFAULT_GATE_BLOCK_COUNT_IN_WINDOW;
  const consecutiveThreshold = opts.gateBlockConsecutive ?? DEFAULT_GATE_BLOCK_CONSECUTIVE;

  const slice = events.slice(-windowSize);
  const blockCounts = new Map();
  for (const e of slice) {
    if (e?.event_type !== "gate_block") continue;
    const name = e.extra?.gate_name;
    if (!name) continue;
    const key = `${e.phase}::${name}`;
    blockCounts.set(key, (blockCounts.get(key) ?? 0) + 1);
  }

  // Suppress finding when acute-streak rule already owns the signal for this
  // key — we don't want diagnose emitting two findings for the same bug.
  const acuteOffenders = new Set();
  const acute = detectGateRepeatedlyBlocked(events, { gateBlockConsecutive: consecutiveThreshold });
  if (acute?.details?.offenders) {
    for (const o of acute.details.offenders) acuteOffenders.add(`${o.phase}::${o.gate_name}`);
  }

  const offenders = [];
  for (const [key, count] of blockCounts) {
    if (count < countThreshold) continue;
    if (acuteOffenders.has(key)) continue;
    const [phase, gate_name] = key.split("::");
    offenders.push({ phase, gate_name, blocks_in_window: count });
  }

  if (offenders.length === 0) return null;
  offenders.sort((a, b) => b.blocks_in_window - a.blocks_in_window || a.gate_name.localeCompare(b.gate_name));

  const summary = offenders
    .map((o) => `${o.phase}/${o.gate_name} (×${o.blocks_in_window} in last ${windowSize})`)
    .join(", ");
  return {
    id: "gate_flapping",
    severity: "medium",
    message: `Gate(s) blocked ≥${countThreshold} times within last ${windowSize} events (flaky, not acutely stuck): ${summary}.`,
    remediation:
      "Flaky gate — investigate non-determinism (race conditions, timing-sensitive assertions, network flakiness). " +
      "If intentional retry-until-pass, consider moving to a ralph loop instead.",
    details: { offenders, window_size: windowSize, count_threshold: countThreshold },
  };
}

// ralph_exhausted within window: each distinct run_id is one finding. We
// dedupe by run_id so a single exhausted loop emitted multiple times through
// re-reads never shows up more than once.
export function detectRalphExhausted(events) {
  const seen = new Map(); // run_id -> event
  for (const e of events) {
    if (e?.event_type !== "ralph_exhausted") continue;
    const runId = e.extra?.run_id;
    if (!runId) continue;
    if (!seen.has(runId)) seen.set(runId, e);
  }
  if (seen.size === 0) return null;
  const runs = [];
  for (const [run_id, e] of seen) {
    runs.push({ run_id, phase: e.phase, max_iter: e.extra?.max_iter ?? null, timestamp: e.timestamp });
  }
  const summary = runs.map((r) => `${r.phase}#${r.run_id}`).join(", ");
  return {
    id: "ralph_exhausted",
    severity: "high",
    message: `${runs.length} ralph loop(s) exhausted without converging: ${summary}.`,
    remediation:
      "Increase --max-iter, split the task into a narrower verifier, or fix a bug in the verifier itself. " +
      "Inspect the per-iteration stderr artifacts under <stateDir>/artifacts/<run_id>/ to see what it kept failing on.",
    details: { runs },
  };
}

// Escalations with no resolved twin.
export function detectUnresolvedEscalations(events) {
  const resolvedIds = new Set();
  for (const e of events) {
    if (e?.event_type !== "escalate_resolved") continue;
    const id = e.extra?.escalation_id;
    if (id) resolvedIds.add(id);
  }
  const open = [];
  for (const e of events) {
    if (e?.event_type !== "escalate") continue;
    const id = e.extra?.escalation_id;
    if (!id) continue;
    if (resolvedIds.has(id)) continue;
    open.push({
      escalation_id: id,
      phase: e.phase,
      to: e.extra?.to ?? null,
      reason: e.extra?.reason ?? null,
      artifact_ref: e.extra?.artifact_ref ?? null,
      timestamp: e.timestamp,
    });
  }
  if (open.length === 0) return null;
  return {
    id: "unresolved_escalations",
    severity: "high",
    message: `${open.length} escalation(s) open (awaiting resolution).`,
    remediation:
      "Resolve each escalation via `node scripts/codex-companion.mjs ledger resolve <flow> <escalation-id> <decision>` " +
      "from the cowork plugin, or equivalent. Open IDs: " + open.map((o) => o.escalation_id).join(", "),
    details: { open },
  };
}

// Budget: only fires when tokenBudget is declared — otherwise we'd spam every
// run with a budget warning for a plan we don't know exists. Summation reads
// extra.token_usage.total on codex_dispatch_complete events (cowork's shape)
// and, for flowforge-side, on auditor_verdict when extra.token_usage is present.
export function detectBudgetExceeded(events, opts = {}) {
  const budget = opts.tokenBudget;
  if (budget == null) return null;
  if (!Number.isFinite(budget) || budget <= 0) return null;

  let total = 0;
  let contributors = 0;
  // Restrict summation to event types documented to carry token_usage:
  // `codex_dispatch_complete` (cowork) and `auditor_verdict` (flowforge).
  // Summing any event that happens to have `extra.token_usage.total` would
  // double-count if a future event type reuses that path.
  for (const e of events) {
    if (e?.event_type !== "codex_dispatch_complete" && e?.event_type !== "auditor_verdict") continue;
    const v = e?.extra?.token_usage?.total;
    if (typeof v === "number" && Number.isFinite(v)) {
      total += v;
      contributors += 1;
    }
  }

  if (contributors === 0) return null;
  if (total < budget) return null;

  const ratio = total / budget;
  const severity = ratio >= 1.5 ? "high" : "medium";
  return {
    id: "budget_exceeded",
    severity,
    message: `Cumulative Codex token spend ${total.toLocaleString()} has crossed the declared budget ${budget.toLocaleString()} (ratio ${ratio.toFixed(2)}x).`,
    remediation:
      "Run `/flowforge:budget` for a per-phase breakdown. Consider raising --token-budget, narrowing phase scope, " +
      "or dispatching smaller chunks to codex_task.",
    details: { total, budget, ratio, dispatch_count: contributors },
  };
}

// schema_drift — reader is older than writer; surfaces a likely plugin
// version mismatch. Emitted at LOW severity because the reader's back-compat
// in state-log already salvages most records.
export function detectSchemaDrift(events) {
  let newerCount = 0;
  let maxSeen = 0;
  for (const e of events) {
    const v = e?.schema_version;
    if (typeof v === "number" && v > READER_SCHEMA_VERSION) {
      newerCount += 1;
      if (v > maxSeen) maxSeen = v;
    }
  }
  if (newerCount === 0) return null;
  return {
    id: "schema_drift",
    severity: "low",
    message:
      `${newerCount} event(s) carry schema_version=${maxSeen} but this reader understands up to ${READER_SCHEMA_VERSION}.`,
    remediation: "Plugin version mismatch across writers — update flowforge (and cowork, if cross-reading its ledger).",
    details: { newer_count: newerCount, max_seen_version: maxSeen, reader_version: READER_SCHEMA_VERSION },
  };
}

// ---------------------------------------------------------------------------
// Dispatcher.
// ---------------------------------------------------------------------------

export function runDiagnoseHeuristics(events, opts = {}) {
  const findings = [];
  const push = (f) => { if (f) findings.push(f); };

  push(detectPhaseStuck(events, opts));
  push(detectGateRepeatedlyBlocked(events, opts));
  push(detectGateFlapping(events, opts));
  push(detectRalphExhausted(events));
  push(detectUnresolvedEscalations(events));
  push(detectBudgetExceeded(events, opts));
  push(detectSchemaDrift(events));

  // Stable ordering: severity ordinal first, then id alpha for determinism.
  findings.sort((a, b) => {
    const sev = (SEVERITY_RANK[a.severity] ?? 99) - (SEVERITY_RANK[b.severity] ?? 99);
    return sev !== 0 ? sev : a.id.localeCompare(b.id);
  });

  if (findings.length === 0 && events.length > 0) {
    findings.push({
      id: "healthy",
      severity: "info",
      message: `No issues detected across ${events.length} recent event(s).`,
      remediation: "",
    });
  }
  if (events.length === 0) {
    findings.push({
      id: "empty_ledger",
      severity: "info",
      message: "STATE.jsonl is empty — no flowforge activity has been recorded in this workspace.",
      remediation: "Run /flowforge:init in the workspace root, then kick off a phase.",
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Rendering.
// ---------------------------------------------------------------------------

export function renderFindingsJson(findings, window) {
  return {
    schema_version: DIAGNOSE_SCHEMA_VERSION,
    generated_at: new Date().toISOString(),
    reader_schema_version: READER_SCHEMA_VERSION,
    window,
    summary: summariseFindings(findings),
    findings,
  };
}

function summariseFindings(findings) {
  const counts = { high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) {
    if (Object.prototype.hasOwnProperty.call(counts, f.severity)) counts[f.severity] += 1;
  }
  return counts;
}

export function renderFindings(findings, window) {
  const lines = [`Diagnose — inspected ${window.entries_inspected} recent event(s).`];
  for (const f of findings) {
    lines.push("");
    lines.push(`[${f.severity.toUpperCase()}] ${f.id}`);
    lines.push(`  ${f.message}`);
    if (f.remediation) lines.push(`  Remediation: ${f.remediation}`);
  }
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// File-backed entry point (used by CLI and integration tests).
// ---------------------------------------------------------------------------

export function runDiagnoseFromFile({ workspaceRoot, lastN = DEFAULT_WINDOW_EVENTS, tokenBudget = null, now = Date.now() }) {
  const paths = resolvePaths(workspaceRoot);
  const all = readEventsSafe(paths.stateFile);
  const tail = lastN > 0 && all.length > lastN ? all.slice(all.length - lastN) : all;
  const findings = runDiagnoseHeuristics(tail, { tokenBudget, now });
  const window = {
    entries_inspected: tail.length,
    entries_requested: lastN,
    state_file: paths.stateFile,
  };
  return { findings, window };
}

function readEventsSafe(stateFile) {
  try {
    return readEvents(stateFile);
  } catch (err) {
    if (err && err.code === "ENOENT") return [];
    throw err;
  }
}

// ---------------------------------------------------------------------------
// CLI.
// ---------------------------------------------------------------------------

function usage() {
  return `Usage: diagnose.mjs [--last N] [--json] [--workspace DIR] [--token-budget NUM]

Reads <workspaceRoot>/.flowforge/STATE.jsonl (or FLOWFORGE_STATE_DIR override),
tails the last N events (default ${DEFAULT_WINDOW_EVENTS}), and prints findings grouped by severity.

Exit codes:
  0  no HIGH findings
  1  one or more HIGH findings (use as a gate-blocker signal)
  2  usage error`;
}

function parseArgs(argv) {
  const out = {
    lastN: DEFAULT_WINDOW_EVENTS,
    json: false,
    workspaceRoot: process.cwd(),
    tokenBudget: null,
    help: false,
  };
  const requireValue = (flag, i) => {
    if (i >= argv.length) {
      const err = new Error(`${flag} requires a value`);
      err.code = "EDIAG_USAGE";
      throw err;
    }
    return argv[i];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--last") {
      const raw = requireValue("--last", ++i);
      const v = parseInt(raw, 10);
      if (!Number.isInteger(v) || v <= 0) {
        const err = new Error(`--last expects a positive integer, got ${raw}`);
        err.code = "EDIAG_USAGE";
        throw err;
      }
      out.lastN = v;
    } else if (a === "--json") {
      out.json = true;
    } else if (a === "--workspace") {
      out.workspaceRoot = requireValue("--workspace", ++i);
    } else if (a === "--token-budget") {
      const raw = requireValue("--token-budget", ++i);
      const v = Number(raw);
      if (!Number.isFinite(v) || v <= 0) {
        const err = new Error(`--token-budget expects a positive number, got ${raw}`);
        err.code = "EDIAG_USAGE";
        throw err;
      }
      out.tokenBudget = v;
    } else if (a === "--help" || a === "-h") {
      out.help = true;
    } else {
      const err = new Error(`unknown argument: ${a}`);
      err.code = "EDIAG_USAGE";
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
  const { findings, window } = runDiagnoseFromFile({
    workspaceRoot: resolve(args.workspaceRoot),
    lastN: args.lastN,
    tokenBudget: args.tokenBudget,
  });
  if (args.json) {
    process.stdout.write(JSON.stringify(renderFindingsJson(findings, window), null, 2) + "\n");
  } else {
    process.stdout.write(renderFindings(findings, window));
  }
  const hasHigh = findings.some((f) => f.severity === "high");
  process.exit(hasHigh ? EXIT_FINDINGS : EXIT_OK);
}
